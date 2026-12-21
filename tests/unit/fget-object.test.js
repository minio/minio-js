/*
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import * as assert from 'node:assert'
import { once } from 'node:events'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { PassThrough, Readable } from 'node:stream'

import { Client } from '../../src/minio.ts'

describe('fGetObject (#1005)', () => {
  const data = 'ABCDEF'
  const etag = 'etag'
  let dir
  let file
  let part

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'minio-fget-'))
    file = path.join(dir, 'file')
    part = `${file}.${Buffer.from(etag).toString('base64')}.part.minio`
  })

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  function client(getPartialObject) {
    const instance = new Client({ endPoint: 'localhost' })
    instance.statObject = async () => ({ etag, size: data.length })
    instance.getPartialObject = getPartialObject
    return instance
  }

  it('resumes a shared part file only once across clients and lets other destinations proceed', async () => {
    await fs.writeFile(file, 'old')
    await fs.writeFile(part, 'AB')
    const offsets = []
    const firstBody = new PassThrough()
    const secondBody = new PassThrough()
    function download(destination, body) {
      return client(async (bucket, object, offset) => {
        offsets.push(offset)
        return offset === 2 ? body : Readable.from([data.slice(offset)])
      }).fGetObject('bucket', 'object', destination)
    }

    const first = download(file, firstBody)
    await once(firstBody, 'resume')
    const alias = `${dir}${path.sep}.${path.sep}file`
    const results = Promise.allSettled([first, download(alias, secondBody)])

    // Keep the first transfer open while an unrelated download finishes.
    const other = path.join(dir, 'other')
    try {
      await client(async () => Readable.from([data])).fGetObject('bucket', 'object', other)
      assert.strictEqual(await fs.readFile(other, 'utf8'), data)
      assert.strictEqual(await fs.readFile(file, 'utf8'), 'old')
    } finally {
      firstBody.end('CDEF')
      secondBody.end('CDEF')
    }

    const settled = await results
    assert.deepStrictEqual(offsets, [2, 0])
    assert.deepStrictEqual(settled, [
      { status: 'fulfilled', value: undefined },
      { status: 'fulfilled', value: undefined },
    ])
    assert.strictEqual(await fs.readFile(file, 'utf8'), data)
    assert.deepStrictEqual((await fs.readdir(dir)).sort(), ['file', 'other'])
  })

  it('keeps a queued relative path anchored to the original working directory', async () => {
    const other = path.join(dir, 'other')
    await fs.mkdir(other)
    const previous = process.cwd()
    const firstBody = new PassThrough()
    try {
      process.chdir(dir)
      const first = client(async () => firstBody).fGetObject('bucket', 'object', file)
      await once(firstBody, 'resume')
      const next = client(async () => Readable.from(['123456'])).fGetObject('bucket', 'object', 'file')
      process.chdir(other)
      firstBody.end(data)
      await Promise.all([first, next])
    } finally {
      process.chdir(previous)
    }
    assert.strictEqual(await fs.readFile(file, 'utf8'), '123456')
    assert.deepStrictEqual(await fs.readdir(other), [])
  })

  it('restarts an oversized part only after the request succeeds', async () => {
    await fs.writeFile(file, 'old')
    await fs.writeFile(part, 'ABCDEFCDEF')
    const denied = client(async () => {
      throw new Error('Access denied')
    })
    await assert.rejects(denied.fGetObject('bucket', 'object', file), /Access denied/)
    assert.strictEqual(await fs.readFile(file, 'utf8'), 'old')
    assert.strictEqual(await fs.readFile(part, 'utf8'), 'ABCDEFCDEF')

    const retry = client(async (bucket, object, offset) => {
      assert.strictEqual(offset, 0)
      return Readable.from([data])
    })
    await retry.fGetObject('bucket', 'object', file)
    assert.strictEqual(await fs.readFile(file, 'utf8'), data)
    assert.deepStrictEqual(await fs.readdir(dir), ['file'])
  })

  it('lets a queued caller resume after a short download', async () => {
    const first = client(async () => Readable.from(['AB']))
    const second = client(async (bucket, object, offset, length, opts) => {
      assert.strictEqual(offset, 2)
      assert.deepStrictEqual(opts, { versionId: 'v2' })
      return Readable.from(['CDEF'])
    })
    await Promise.all([
      assert.rejects(first.fGetObject('bucket', 'object', file), /Size mismatch/),
      second.fGetObject('bucket', 'object', file, { versionId: 'v2' }),
    ])
    assert.strictEqual(await fs.readFile(file, 'utf8'), data)
  })

  it('checks each client independently when a complete part is ready to rename', async () => {
    await fs.writeFile(part, data)
    const allowed = client(async () => assert.fail('a complete part needs no GET'))
    const denied = client(async () => assert.fail('a failed stat needs no GET'))
    denied.statObject = async () => {
      throw new Error('Access denied')
    }

    await Promise.all([
      allowed.fGetObject('bucket', 'object', file),
      assert.rejects(denied.fGetObject('bucket', 'object', file), /Access denied/),
    ])
    assert.strictEqual(await fs.readFile(file, 'utf8'), data)
  })

  it('does not open a part file if the GET fails', async () => {
    await fs.writeFile(file, 'old')
    const denied = client(async () => {
      throw new Error('Access denied')
    })
    await assert.rejects(denied.fGetObject('bucket', 'object', file), /Access denied/)
    assert.strictEqual(await fs.readFile(file, 'utf8'), 'old')
    assert.deepStrictEqual(await fs.readdir(dir), ['file'])
  })
})
