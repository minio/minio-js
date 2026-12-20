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

import { InvalidBucketNameError } from '../../src/errors.ts'
import { CopyDestinationOptions, CopySourceOptions } from '../../src/helpers.ts'
import { isValidBucketName } from '../../src/internal/helper.ts'
import { PostPolicy } from '../../src/internal/post-policy.ts'

// A bucket name is a sequence of period-separated DNS labels, and every label
// must begin and end with a lowercase letter or digit. A period adjacent to a
// hyphen makes a label begin or end with a hyphen, so `my.-bucket` and
// `my-.bucket` are invalid even though they only contain allowed characters.
describe('isValidBucketName', () => {
  const valid = [
    'abc',
    'a.b',
    'a-b',
    'my-bucket',
    'my.bucket',
    'my-bucket.name',
    'my--bucket',
    'my.b-c.d-e',
    '1.2.3',
    'a1.b2-c3',
    'a'.repeat(63),
  ]

  const invalid = [
    // period adjacent to a hyphen
    'my.-bucket',
    'my-.bucket',
    'a.-b',
    'a-.b',
    'my.-.bucket',
    'my-.-bucket',
    'my.bucket.-c',
    'my.bucket-.c',
    // already rejected before
    'my..bucket',
    '192.168.1.1',
    'MyBucket',
    '-mybucket',
    'mybucket-',
    '.mybucket',
    'mybucket.',
    'my_bucket',
    'my bucket',
    'ab',
    'a'.repeat(64),
    // not strings
    undefined,
    null,
    123,
    {},
  ]

  for (const bucket of valid) {
    it(`should accept ${JSON.stringify(bucket)}`, () => {
      assert.strictEqual(isValidBucketName(bucket), true)
    })
  }

  for (const bucket of invalid) {
    it(`should reject ${JSON.stringify(bucket)}`, () => {
      assert.strictEqual(isValidBucketName(bucket), false)
    })
  }
})

describe('bucket name validation in synchronous validators', () => {
  const invalid = ['my.-bucket', 'my-.bucket']

  for (const bucket of invalid) {
    it(`PostPolicy.setBucket should reject ${bucket}`, () => {
      assert.throws(() => new PostPolicy().setBucket(bucket), InvalidBucketNameError)
    })

    it(`CopySourceOptions.validate should reject ${bucket}`, () => {
      const options = new CopySourceOptions({ Bucket: bucket, Object: 'object' })
      assert.throws(() => options.validate(), InvalidBucketNameError)
    })

    it(`CopyDestinationOptions.validate should reject ${bucket}`, () => {
      const options = new CopyDestinationOptions({ Bucket: bucket, Object: 'object' })
      assert.throws(() => options.validate(), InvalidBucketNameError)
    })
  }

  it('PostPolicy.setBucket should accept a valid bucket', () => {
    const policy = new PostPolicy()
    policy.setBucket('my-bucket.name')
    assert.deepStrictEqual(policy.policy.conditions, [['eq', '$bucket', 'my-bucket.name']])
    assert.strictEqual(policy.formData.bucket, 'my-bucket.name')
  })
})
