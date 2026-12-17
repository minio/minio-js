/*
 * Copyright (c) 2015-2025 MinIO, Inc.
 *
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
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'

import { fallbackPartFilePath } from '../../src/internal/helper.ts'
import * as Minio from '../../src/minio.ts'

// fGetObject() downloads into `${filePath}.${base64(etag)}.part.minio` and renames
// it once the object is complete. On a filesystem with 255-byte path components
// that name does not fit next to a destination basename that is valid on its own
// (e.g. 250 bytes), so the download used to fail with ENAMETOOLONG.

const BUCKET = 'test-bucket'
const OBJECT = 'test-object'
const ETAG = '5eb63bbbe01eeed093cb22bb8f5acdc3'
const BODY = Buffer.from(Array.from({ length: 64 * 1024 }, (_, i) => i % 251))
const LAST_MODIFIED = new Date('2024-01-01T00:00:00Z').toUTCString()

// Destination basenames that are valid by themselves, but leave no room for the
// `.<base64(etag)>.part.minio` suffix (1 + 44 + 11 bytes).
const LONG_ASCII_NAME = `${'a'.repeat(251)}.bin` // 255 bytes, the longest a component may be
const LONG_UTF8_NAME = `${'文件'.repeat(40)}.bin` // 244 bytes, 84 characters

function isPartFile(name) {
  return name.endsWith('.part.minio')
}

describe('fallbackPartFilePath()', () => {
  it('is bounded and gives the same name on every attempt', () => {
    const filePath = path.join('downloads', 'a'.repeat(255))
    const partFile = fallbackPartFilePath(filePath, ETAG)

    assert.strictEqual(partFile, fallbackPartFilePath(filePath, ETAG))
    assert.strictEqual(path.dirname(partFile), 'downloads')
    assert.ok(Buffer.byteLength(path.basename(partFile)) <= 255)
    assert.notStrictEqual(partFile, fallbackPartFilePath(filePath, 'another-etag'), 'must not reuse stale data')
    assert.notStrictEqual(partFile, fallbackPartFilePath(path.join('downloads', 'b'.repeat(255)), ETAG))
  })

  it('keeps the directory part as written', () => {
    const partFile = fallbackPartFilePath('link/../file.bin', ETAG)

    assert.strictEqual(path.dirname(partFile), 'link/..')
    assert.strictEqual(partFile, `link/../${path.basename(partFile)}`)
  })

  it('keeps the drive prefix of drive-relative Windows paths', () => {
    // `D:<name>` is relative to the current directory of drive D:, so a part
    // file without the prefix would be created in the working directory instead.
    const partFile = fallbackPartFilePath(`D:${'a'.repeat(255)}`, ETAG, path.win32)

    assert.strictEqual(path.win32.dirname(partFile), 'D:')
    assert.ok(!partFile.startsWith('D:\\'))
  })

  it('keeps the directory of absolute Windows paths', () => {
    const partFile = fallbackPartFilePath('D:\\downloads\\file.bin', ETAG, path.win32)

    assert.strictEqual(path.win32.dirname(partFile), 'D:\\downloads')
  })
})

describe('fGetObject() with long destination basenames', () => {
  let server
  let port
  let tmpDir
  let client
  let requests
  // Number of bytes the server sends per GET; the rest is cut off to simulate
  // a download that stops halfway.
  let getBytes

  before((done) => {
    server = http.createServer((req, res) => {
      requests.push({ method: req.method, url: req.url, range: req.headers.range })
      req.resume()
      req.on('end', () => {
        const headers = {
          'content-length': String(BODY.length),
          etag: `"${ETAG}"`,
          'last-modified': LAST_MODIFIED,
        }
        if (req.method === 'HEAD') {
          res.writeHead(200, headers)
          return res.end()
        }
        if (req.method !== 'GET') {
          res.writeHead(405)
          return res.end()
        }

        const match = /^bytes=(\d+)-$/.exec(req.headers.range || '')
        const start = match ? Number(match[1]) : 0
        const chunk = BODY.subarray(start, start + getBytes)
        res.writeHead(match ? 206 : 200, {
          ...headers,
          'content-length': String(chunk.length),
          ...(match && { 'content-range': `bytes ${start}-${BODY.length - 1}/${BODY.length}` }),
        })
        res.end(chunk)
      })
    })
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port
      done()
    })
  })

  after((done) => server.close(done))

  beforeEach(() => {
    requests = []
    getBytes = BODY.length
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minio-fget-'))
    client = new Minio.Client({
      endPoint: '127.0.0.1',
      port,
      accessKey: 'accesskey',
      secretKey: 'secretkey',
      useSSL: false,
      region: 'us-east-1',
    })
  })

  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }))

  it('downloads to an ASCII basename that only fits without the part-file suffix', async () => {
    const filePath = path.join(tmpDir, LONG_ASCII_NAME)

    await client.fGetObject(BUCKET, OBJECT, filePath)

    assert.deepStrictEqual(fs.readFileSync(filePath), BODY)
    assert.deepStrictEqual(fs.readdirSync(tmpDir), [LONG_ASCII_NAME], 'no part file should be left behind')
    assert.deepStrictEqual(
      requests.map((r) => [r.method, r.range]),
      [
        ['HEAD', undefined],
        ['GET', undefined],
      ],
    )
  })

  it('downloads to a UTF-8 basename that only fits without the part-file suffix', async () => {
    const filePath = path.join(tmpDir, LONG_UTF8_NAME)
    assert.ok(Buffer.byteLength(LONG_UTF8_NAME) <= 255 && Buffer.byteLength(LONG_UTF8_NAME) + 56 > 255)

    await client.fGetObject(BUCKET, OBJECT, filePath)

    assert.deepStrictEqual(fs.readFileSync(filePath), BODY)
    assert.deepStrictEqual(fs.readdirSync(tmpDir), [LONG_UTF8_NAME], 'no part file should be left behind')
  })

  it('keeps the legacy part-file name for ordinary destinations', async () => {
    const filePath = path.join(tmpDir, 'ordinary.bin')
    const legacyPartFile = `${filePath}.${Buffer.from(ETAG).toString('base64')}.part.minio`
    fs.writeFileSync(legacyPartFile, BODY.subarray(0, 100))

    await client.fGetObject(BUCKET, OBJECT, filePath)

    assert.deepStrictEqual(fs.readFileSync(filePath), BODY)
    assert.deepStrictEqual(fs.readdirSync(tmpDir), ['ordinary.bin'])
    assert.strictEqual(requests.at(-1).range, 'bytes=100-', 'the legacy part file should be resumed')
  })

  it('resumes a long-name download from a bounded part file in the same directory', async () => {
    const filePath = path.join(tmpDir, LONG_ASCII_NAME)

    // The first attempt stops halfway and leaves its part file behind.
    getBytes = 1000
    await assert.rejects(client.fGetObject(BUCKET, OBJECT, filePath), /Size mismatch/)
    assert.ok(!fs.existsSync(filePath), 'the destination must not exist before the download completes')

    const partFiles = fs.readdirSync(tmpDir).filter(isPartFile)
    assert.strictEqual(partFiles.length, 1, `expected one part file, got ${partFiles}`)
    assert.ok(Buffer.byteLength(partFiles[0]) <= 255, `part file name is not bounded: ${partFiles[0].length} bytes`)
    assert.strictEqual(fs.statSync(path.join(tmpDir, partFiles[0])).size, 1000)

    // The second attempt must find that part file again and only fetch the rest.
    getBytes = BODY.length
    await client.fGetObject(BUCKET, OBJECT, filePath)

    assert.deepStrictEqual(fs.readFileSync(filePath), BODY)
    assert.deepStrictEqual(fs.readdirSync(tmpDir), [LONG_ASCII_NAME])
    assert.deepStrictEqual(
      requests.map((r) => [r.method, r.range]),
      [
        ['HEAD', undefined],
        ['GET', undefined],
        ['HEAD', undefined],
        ['GET', 'bytes=1000-'],
      ],
    )
  })

  it('puts the part file beside the final file when the path goes through a symlink and ".."', async function () {
    if (process.platform === 'win32') {
      // Windows resolves ".." lexically and needs privileges to create symlinks.
      return this.skip()
    }

    // tmpDir/link -> tmpDir/real/nested, so POSIX resolves `link/../<name>` to
    // tmpDir/real/<name>, not to tmpDir/<name>.
    const realDir = path.join(tmpDir, 'real')
    fs.mkdirSync(path.join(realDir, 'nested'), { recursive: true })
    fs.symlinkSync(path.join(realDir, 'nested'), path.join(tmpDir, 'link'))
    // Not path.join(), which would collapse `link/..` before the download starts.
    const filePath = `${path.join(tmpDir, 'link')}/../${LONG_ASCII_NAME}`

    getBytes = 1000
    await assert.rejects(client.fGetObject(BUCKET, OBJECT, filePath), /Size mismatch/)

    assert.deepStrictEqual(
      fs.readdirSync(realDir).filter(isPartFile).length,
      1,
      'the part file belongs next to the resolved destination',
    )
    assert.deepStrictEqual(fs.readdirSync(tmpDir).filter(isPartFile), [], 'no part file in the lexical directory')

    getBytes = BODY.length
    await client.fGetObject(BUCKET, OBJECT, filePath)

    assert.deepStrictEqual(fs.readFileSync(path.join(realDir, LONG_ASCII_NAME)), BODY)
    // `nested` is the symlink's target; the download sits next to it, where `link/..` resolves.
    assert.deepStrictEqual(
      fs.readdirSync(realDir).filter((name) => name !== 'nested'),
      [LONG_ASCII_NAME],
    )
    assert.strictEqual(requests.at(-1).range, 'bytes=1000-')
  })
})
