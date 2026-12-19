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
import * as fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'

import Nock from 'nock'

// How this file is loaded depends on the Node version. Node 16/18 compile it to
// CommonJS through babel-register, where `import.meta` is a syntax error. Node
// 22.12+ detect the import syntax and evaluate the file as native ESM without
// babel-register, where `require` is not defined. `createRequire` works in
// both; it is anchored at the working directory, which mocha already resolves
// `spec` against.
const loadRequire = createRequire(path.join(process.cwd(), 'package.json'))

const STS_ORIGIN = 'https://sts.us-east-1.amazonaws.com'
const ROLE_ARN = 'arn:aws:iam::123456789012:role/test-role'
const ENV_KEYS = ['AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_REGION', 'AWS_ROLE_ARN', 'AWS_ROLE_SESSION_NAME']

function successXml(expiration) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<AssumeRoleWithWebIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
  <AssumeRoleWithWebIdentityResult>
    <Credentials>
      <AccessKeyId>AKIAEXAMPLE</AccessKeyId>
      <SecretAccessKey>secret-key</SecretAccessKey>
      <SessionToken>session-token</SessionToken>
      <Expiration>${expiration}</Expiration>
    </Credentials>
  </AssumeRoleWithWebIdentityResult>
</AssumeRoleWithWebIdentityResponse>`
}

const expiresInAnHour = () => new Date(Date.now() + 3600_000).toISOString()

// Regression test: fetchCredentialsUsingTokenFile() used to append every
// AssumeRoleWithWebIdentity parameter — including the bearer WebIdentityToken —
// to the URL query string of a POST with an empty body and no Content-Type.
describe('IamAwsProvider — web identity token file (IRSA)', () => {
  let tmpDir
  let tokenFile
  const savedEnv = {}

  before(async () => {
    Nock.disableNetConnect()
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'minio-js-irsa-'))
    tokenFile = path.join(tmpDir, 'token')
  })

  after(async () => {
    Nock.enableNetConnect()
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key]
      delete process.env[key]
    }
    Nock.cleanAll()
  })

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = savedEnv[key]
      }
    }
    Nock.cleanAll()
  })

  // babel-register compiles `import * as https from 'node:https'` into a
  // snapshot of the module's exports. Another test file may have loaded the
  // provider (through `src/minio.ts`) before nock was activated, in which case
  // it holds Node's un-patched `https.request` and would bypass nock. Loading
  // the module here, with nock already active, avoids that load-order dependency.
  function loadProvider() {
    const moduleId = loadRequire.resolve('./src/IamAwsProvider.ts')
    delete loadRequire.cache[moduleId]
    return loadRequire(moduleId).IamAwsProvider
  }

  // Records `count` POSTs to the STS root. `.post('/')` matches a request target
  // of exactly `/`: a request that carries a query string (the old behaviour)
  // does not match, and the provider fails with a nock "no match" error.
  function interceptSts(count, expirationFor) {
    const requests = []
    const scope = Nock(STS_ORIGIN)
      .post('/')
      .times(count)
      .reply(function (uri, requestBody) {
        requests.push({ uri, headers: this.req.headers, body: requestBody })
        return [200, successXml(expirationFor(requests.length))]
      })
    return { scope, requests }
  }

  async function configure(token) {
    await fs.writeFile(tokenFile, token)
    process.env.AWS_WEB_IDENTITY_TOKEN_FILE = tokenFile
    process.env.AWS_REGION = 'us-east-1'
    process.env.AWS_ROLE_ARN = ROLE_ARN
    process.env.AWS_ROLE_SESSION_NAME = 'test-session'
  }

  async function fetchWithToken(token) {
    await configure(token)

    const { scope, requests } = interceptSts(1, expiresInAnHour)

    const Provider = loadProvider()
    const credentials = await new Provider({}).getCredentials()
    scope.done()

    assert.strictEqual(requests.length, 1, 'expected exactly one STS request')
    return { credentials, request: requests[0] }
  }

  it('sends the STS parameters as a form-urlencoded POST body, not in the URL', async () => {
    const token = 'header.payload.signature'
    const { credentials, request } = await fetchWithToken(token)

    // The request target must carry no parameters at all — in particular no token.
    assert.strictEqual(request.uri, '/')
    assert.ok(!request.uri.includes('WebIdentityToken'), `token leaked into the URL: ${request.uri}`)

    assert.strictEqual(request.headers['content-type'], 'application/x-www-form-urlencoded; charset=utf-8')

    assert.strictEqual(typeof request.body, 'string', 'expected a string request body')
    const params = new URLSearchParams(request.body)
    assert.strictEqual(params.get('Action'), 'AssumeRoleWithWebIdentity')
    assert.strictEqual(params.get('Version'), '2011-06-15')
    assert.strictEqual(params.get('RoleArn'), ROLE_ARN)
    assert.strictEqual(params.get('RoleSessionName'), 'test-session')
    assert.strictEqual(params.get('WebIdentityToken'), token)
    assert.strictEqual(request.headers['content-length'], String(Buffer.byteLength(request.body)))

    assert.strictEqual(credentials.getAccessKey(), 'AKIAEXAMPLE')
    assert.strictEqual(credentials.getSecretKey(), 'secret-key')
    assert.strictEqual(credentials.getSessionToken(), 'session-token')
  })

  it('keeps a large OIDC token out of the request target', async () => {
    // AWS STS accepts WebIdentityToken values of up to 20,000 characters; such
    // a token overflows the 8–16 KiB request-line limit of common HTTP servers.
    const token = `eyJ${'a'.repeat(18_000)}.signature`
    const { request } = await fetchWithToken(token)

    assert.strictEqual(request.uri, '/')
    assert.strictEqual(new URLSearchParams(request.body).get('WebIdentityToken'), token)
  })

  it('trims trailing newlines from the token file', async () => {
    // A newline left in the token makes STS reject it as an invalid JWT.
    for (const suffix of ['\n', '\r\n', '\n\n']) {
      const { request } = await fetchWithToken(`header.payload.signature${suffix}`)
      assert.strictEqual(new URLSearchParams(request.body).get('WebIdentityToken'), 'header.payload.signature')
    }
  })

  it('re-reads the token file when the credentials are refreshed', async () => {
    // The first response is already expired, so the second getCredentials() call
    // on the same provider has to refresh instead of reusing the cached credentials.
    const { scope, requests } = interceptSts(2, (n) =>
      n === 1 ? new Date(Date.now() - 1000).toISOString() : expiresInAnHour(),
    )

    const Provider = loadProvider()
    const provider = new Provider({})

    await configure('first.token.value')
    await provider.getCredentials()

    // The projected token is rotated in place between the two calls.
    await fs.writeFile(tokenFile, 'second.token.value')
    await provider.getCredentials()
    scope.done()

    assert.strictEqual(requests.length, 2, 'expected the expired credentials to be refreshed')
    assert.strictEqual(new URLSearchParams(requests[0].body).get('WebIdentityToken'), 'first.token.value')
    assert.strictEqual(new URLSearchParams(requests[1].body).get('WebIdentityToken'), 'second.token.value')
  })
})
