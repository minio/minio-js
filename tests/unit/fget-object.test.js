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
import * as http from 'node:http'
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

  async function checkSharedPart(target, alias, other) {
    const partial = `${target}.${Buffer.from(etag).toString('base64')}.part.minio`
    await fs.writeFile(target, 'old')
    await fs.writeFile(partial, 'AB')
    const offsets = []
    const firstBody = new PassThrough()
    function download(destination, body) {
      return client(async (bucket, object, offset) => {
        offsets.push(offset)
        return body ?? Readable.from([data.slice(offset)])
      }).fGetObject('bucket', 'object', destination)
    }

    const first = download(target, firstBody)
    await once(firstBody, 'resume')
    const results = Promise.allSettled([first, download(alias)])

    // Keep the first transfer open while an unrelated download finishes.
    let during
    try {
      await client(async () => Readable.from(['123456'])).fGetObject('bucket', 'object', other)
      during = await fs.readFile(target, 'utf8')
    } finally {
      firstBody.end('CDEF')
    }

    const settled = await results
    assert.deepStrictEqual(offsets, [2, 0])
    assert.strictEqual(during, 'old')
    assert.deepStrictEqual(settled, [
      { status: 'fulfilled', value: undefined },
      { status: 'fulfilled', value: undefined },
    ])
    assert.strictEqual(await fs.readFile(target, 'utf8'), data)
    assert.strictEqual(await fs.readFile(other, 'utf8'), '123456')
    await assert.rejects(fs.stat(partial), { code: 'ENOENT' })
  }

  it('resumes a shared part file only once across clients and lets other destinations proceed', async () => {
    await checkSharedPart(file, `${dir}${path.sep}.${path.sep}file`, path.join(dir, 'other'))
    assert.deepStrictEqual((await fs.readdir(dir)).sort(), ['file', 'other'])
  })

  async function checkDownloadOrder(target, destination) {
    const first = client(async () => Readable.from([data]))
    first.statObject = async () => {
      await new Promise((resolve) => setImmediate(resolve))
      return { etag, size: data.length }
    }
    const second = client(async () => Readable.from(['123456']))
    second.statObject = async () => {
      assert.strictEqual(await fs.readFile(target, 'utf8'), data)
      return { etag: 'other', size: data.length }
    }

    const results = await Promise.allSettled([
      first.fGetObject('bucket', 'first', target),
      second.fGetObject('bucket', 'second', destination),
    ])
    assert.deepStrictEqual(results, [
      { status: 'fulfilled', value: undefined },
      { status: 'fulfilled', value: undefined },
    ])
    assert.strictEqual(await fs.readFile(destination, 'utf8'), '123456')
    assert.strictEqual(await fs.readFile(target, 'utf8'), '123456')
  }

  for (const [name, alias] of [
    ['file', './/file'],
    ['file', 'FILE'],
    ['caf\u00e9', 'cafe\u0301'],
  ]) {
    it(`orders aliases but permits independent transfers for ${name} and ${alias}`, async () => {
      const target = path.join(dir, name)
      const destination = `${dir}/${alias}`
      // The temporary directory can be on a case-sensitive or case-insensitive volume.
      await fs.writeFile(target, 'first')
      await fs.writeFile(destination, 'second')
      const sameFile = (await fs.readFile(target, 'utf8')) === 'second'
      if (!sameFile) {
        // A retry under another spelling must leave the active part visible to other callers.
        const upper = path.join(dir, name.toUpperCase())
        const aliasOfTarget = (await fs.readFile(upper, 'utf8').catch(() => undefined)) === 'first'
        const retryPath = aliasOfTarget ? upper : `${dir}/./${name}`
        await fs.unlink(target)
        await fs.unlink(destination)
        const body = new PassThrough()
        const first = client(async () => body).fGetObject('bucket', 'first', target)
        const queued = client(async () => Readable.from(['retry!']))
        queued.statObject = async () => ({ etag: 'retry', size: data.length })
        const retry = queued.fGetObject('bucket', 'retry', retryPath)
        const second = client(async () => Readable.from(['123456'])).fGetObject('bucket', 'second', destination)
        try {
          await second
          assert.strictEqual(await fs.readFile(destination, 'utf8'), '123456')
          await assert.rejects(fs.stat(target), { code: 'ENOENT' })
        } finally {
          body.end(data)
          await Promise.all([first, retry])
        }
        assert.strictEqual(await fs.readFile(target, 'utf8'), 'retry!')
        return
      }

      await checkDownloadOrder(target, destination)
    })
  }

  it('keeps a queued relative path anchored and waits for the previous rename before checking metadata', async () => {
    const other = path.join(dir, 'other')
    await fs.mkdir(other)
    const previous = process.cwd()
    const firstBody = new PassThrough()
    try {
      process.chdir(dir)
      const target = path.join(dir, 'new', 'file')
      const first = client(async () => firstBody).fGetObject('bucket', 'object', target)
      await once(firstBody, 'resume')
      const second = client(async () => Readable.from(['123456']))
      second.statObject = async () => {
        assert.strictEqual(await fs.readFile(target, 'utf8'), data)
        return { etag, size: data.length }
      }
      const next = second.fGetObject('bucket', 'object', path.join('new', 'file'))
      process.chdir(other)
      firstBody.end(data)
      await Promise.all([first, next])
    } finally {
      process.chdir(previous)
    }
    assert.strictEqual(await fs.readFile(path.join(dir, 'new', 'file'), 'utf8'), '123456')
    assert.deepStrictEqual(await fs.readdir(other), [])
  })

  for (const relative of ['file', path.join('new', 'file')]) {
    it(`orders directory aliases before checking metadata for ${relative}`, async () => {
      const shared = path.join(dir, 'shared')
      const link = path.join(dir, 'link')
      await fs.mkdir(shared)
      await fs.symlink(shared, link, 'junction')
      await checkDownloadOrder(path.join(link, relative), path.join(shared, relative))
    })
  }

  it('shares the part file when a directory symlink names the same destination', async () => {
    const shared = path.join(dir, 'shared')
    const link = path.join(dir, 'link')
    await fs.mkdir(shared)
    await fs.symlink(shared, link, 'junction')
    await checkSharedPart(path.join(shared, 'file'), path.join(link, 'file'), file)
  })

  if (process.platform !== 'win32') {
    it('orders directory aliases reached through .. after a missing directory', async () => {
      const shared = path.join(dir, 'shared')
      const link = path.join(dir, 'link')
      await fs.mkdir(shared)
      await fs.symlink(shared, link)
      await checkDownloadOrder(`${dir}/missing/../link/file`, path.join(shared, 'file'))
    })

    it('follows a symlink before .. without blocking the unrelated lexical path', async () => {
      const shared = path.join(dir, 'shared')
      const child = path.join(shared, 'child')
      const link = path.join(dir, 'link')
      await fs.mkdir(child, { recursive: true })
      await fs.symlink(child, link)
      await checkSharedPart(path.join(shared, 'file'), `${link}/../file`, file)
    })
  }

  it('rejects a dangling directory link before another download can create its target', async () => {
    const shared = path.join(dir, 'shared')
    const link = path.join(dir, 'link')
    await fs.symlink(shared, link, 'junction')
    const first = client(async () => Readable.from([data]))
    first.statObject = async () => {
      await client(async () => Readable.from(['123456'])).fGetObject('bucket', 'second', path.join(shared, 'file'))
      return { etag, size: data.length }
    }

    await assert.rejects(first.fGetObject('bucket', 'first', path.join(link, 'file')), { code: 'ENOENT' })
    await assert.rejects(fs.stat(shared), { code: 'ENOENT' })
  })

  it('does not create missing directories before checking access to the object', async () => {
    const denied = client(async () => assert.fail('a failed stat needs no GET'))
    denied.statObject = async () => {
      throw new Error('Access denied')
    }
    await assert.rejects(denied.fGetObject('bucket', 'object', path.join(dir, 'missing', 'file')), /Access denied/)
    assert.deepStrictEqual(await fs.readdir(dir), [])
  })

  for (const [name, contents, tag] of [
    ['short', 'AB', etag],
    ['complete', data, etag],
    ['oversized', 'ABCDEFCDEF', etag],
    ['untagged', 'AB', ''],
  ]) {
    it(`leaves both names of a hard-linked ${name} part untouched`, async () => {
      const other = path.join(dir, 'other')
      const partial = tag ? part : `${file}..part.minio`
      await fs.writeFile(file, 'old')
      await fs.writeFile(other, contents)
      await fs.link(other, partial)

      const instance = client(async (bucket, object, offset) => Readable.from([data.slice(offset)]))
      instance.statObject = async () => ({ etag: tag, size: data.length })
      const run = () => instance.fGetObject('bucket', 'object', file)
      await assert.rejects(run(), /part file/)

      assert.strictEqual(await fs.readFile(other, 'utf8'), contents)
      assert.strictEqual(await fs.readFile(file, 'utf8'), 'old')
      assert.strictEqual(await fs.readFile(partial, 'utf8'), contents)

      await fs.unlink(partial)
      await run()
      assert.strictEqual(await fs.readFile(file, 'utf8'), data)
    })
  }

  if (process.platform !== 'win32') {
    it('leaves a symlink at the part file untouched', async () => {
      const other = path.join(dir, 'other')
      await fs.writeFile(other, 'AB')
      await fs.symlink(other, part)
      const instance = client(async () => Readable.from(['CDEF']))

      await assert.rejects(instance.fGetObject('bucket', 'object', file), /part file/)
      assert.strictEqual(await fs.readFile(other, 'utf8'), 'AB')
      assert.strictEqual(await fs.readlink(part), other)
      await assert.rejects(fs.stat(file), { code: 'ENOENT' })
    })
  }

  for (const existing of [false, true]) {
    it(`leaves a part ${existing ? 'replaced' : 'created'} during GET untouched`, async () => {
      if (existing) {
        await fs.writeFile(part, 'AB')
      }
      const body = Readable.from([data])
      const instance = client(async () => {
        if (existing) {
          await fs.rename(part, path.join(dir, 'saved'))
        }
        await fs.writeFile(part, 'CD')
        return body
      })

      await assert.rejects(instance.fGetObject('bucket', 'object', file), existing ? /part file/ : { code: 'EEXIST' })
      assert.strictEqual(body.destroyed, true)
      assert.strictEqual(await fs.readFile(part, 'utf8'), 'CD')
      await assert.rejects(fs.stat(file), { code: 'ENOENT' })
    })
  }

  it('does not rename a replacement part when a download finishes', async () => {
    const body = new PassThrough()
    const download = client(async () => body).fGetObject('bucket', 'object', file)
    await once(body, 'resume')
    try {
      await fs.rename(part, path.join(dir, 'saved'))
      await fs.writeFile(part, '123456')
    } finally {
      body.end(data)
    }

    await assert.rejects(download, /part file/)
    assert.strictEqual(await fs.readFile(part, 'utf8'), '123456')
    await assert.rejects(fs.stat(file), { code: 'ENOENT' })
  })

  it('leaves an oversized part intact if the response fails while opening it', async () => {
    await fs.writeFile(part, 'ABCDEFCDEF')
    const failed = client(async () => {
      const body = new PassThrough()
      process.nextTick(() => body.destroy(new Error('Read failed')))
      return body
    })
    const retry = client(async () => {
      assert.strictEqual(await fs.readFile(part, 'utf8'), 'ABCDEFCDEF')
      return Readable.from([data])
    })

    await Promise.all([
      assert.rejects(failed.fGetObject('bucket', 'object', file), /Read failed/),
      retry.fGetObject('bucket', 'object', file),
    ])
    assert.strictEqual(await fs.readFile(file, 'utf8'), data)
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

  // Return the original metadata, then replace the object before the GET.
  async function downloadReplacement(tagged) {
    let headers
    const server = http.createServer((req, res) => {
      res.setHeader('Connection', 'close')
      if (req.method === 'HEAD') {
        res.setHeader('Content-Length', data.length)
        if (tagged) {
          res.setHeader('ETag', `"${etag}"`)
        }
        return res.end()
      }
      headers = req.headers
      if (headers['if-match'] === `"${etag}"`) {
        res.writeHead(412, { 'Content-Type': 'application/xml' })
        return res.end('<Error><Code>PreconditionFailed</Code></Error>')
      }
      res.statusCode = headers.range ? 206 : 200
      res.end(headers.range ? '3456' : '123456')
    })

    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const instance = new Client({
        endPoint: '127.0.0.1',
        port: server.address().port,
        region: 'us-east-1',
        useSSL: false,
      })
      const download = instance.fGetObject('bucket', 'object', file)
      if (tagged) {
        await assert.rejects(download, { code: 'PreconditionFailed' })
      } else {
        await download
      }
      return headers
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  }

  for (const [name, initial, range] of [
    ['fresh download', undefined, undefined],
    ['resume', 'AB', 'bytes=2-'],
    ['oversized restart', 'ABCDEFCDEF', undefined],
  ]) {
    it(`rejects a changed object before writing the part (${name})`, async () => {
      await fs.writeFile(file, 'old')
      if (initial) {
        await fs.writeFile(part, initial)
      }
      const headers = await downloadReplacement(true)
      assert.strictEqual(headers.range, range)
      assert.strictEqual(await fs.readFile(file, 'utf8'), 'old')
      if (initial) {
        assert.strictEqual(await fs.readFile(part, 'utf8'), initial)
      } else {
        assert.deepStrictEqual(await fs.readdir(dir), ['file'])
      }
    })
  }

  for (const stale of ['AB', 'ABCDEF']) {
    it(`ignores an untagged ${stale.length}-byte part when the server omits the ETag`, async () => {
      await fs.writeFile(`${file}..part.minio`, stale)
      const headers = await downloadReplacement(false)
      assert.strictEqual(headers?.['if-match'], undefined)
      assert.strictEqual(headers?.range, undefined)
      assert.strictEqual(await fs.readFile(file, 'utf8'), '123456')
    })
  }

  it('keeps the file precondition separate from version and encryption options', async () => {
    await fs.writeFile(part, 'AB')
    const opts = Object.freeze({ versionId: 'v2', SSECustomerAlgorithm: 'AES256' })
    const instance = new Client({ endPoint: 'localhost' })
    instance.statObject = async () => ({ etag, size: data.length })
    const requests = []
    instance.makeRequestAsync = async (request) => {
      requests.push(request)
      return Readable.from(['CDEF'])
    }

    await instance.fGetObject('bucket', 'object', file, opts)
    const direct = await instance.getPartialObject('bucket', 'object', 2, 0, opts)
    direct.destroy()

    const [download, partial] = requests
    assert.strictEqual(await fs.readFile(file, 'utf8'), data)
    assert.strictEqual(new URLSearchParams(download.query).get('versionId'), 'v2')
    assert.strictEqual(download.query, partial.query)
    assert.strictEqual(partial.headers['X-Amz-Server-Side-Encryption-Customer-Algorithm'], 'AES256')
    assert.strictEqual(partial.headers['if-match'], undefined)
    assert.deepStrictEqual(download.headers, { ...partial.headers, 'if-match': `"${etag}"` })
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
