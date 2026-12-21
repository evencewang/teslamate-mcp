import { spawnSync } from 'node:child_process'
import { createHash, publicEncrypt, randomBytes } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { checkDirectory, clientId, readPrivate, readRecord } from '../src/auth.ts'

// Operator-only helper. The server image excludes this script and has no SSM access.
function main([action, directory, name, ...rest]: string[]) {
  const helper = process.env.TMCP_SSM_HELPER, root = process.env.TMCP_DEPLOY_ROOT
  if (!helper || !isAbsolute(helper) || !root || !/^\/[a-zA-Z0-9_/-]+$/.test(root) ||
      !['check', 'install', 'rotate', 'revoke'].includes(action) || rest.length) throw new Error()
  const file = clientId.parse(name) + '.json'
  const remote = (body: string) => {
    const result = spawnSync('bash', [helper], {
      input: `set -eu
umask 077
cd '${root}/private/server/clients'
test ! -L '${file}'
${body}
`, encoding: 'utf8', timeout: 90000,
    })
    if (result.status !== 0) throw new Error()
    return result.stdout.trim()
  }
  if (action === 'revoke') {
    remote(`test -f '${file}' && rm -- '${file}'
test ! -e '${file}'`)
    return
  }
  checkDirectory(directory)
  const local = join(directory, file)
  const record = readRecord(local)
  const bytes = readPrivate(local, 2048)
  if (JSON.stringify(JSON.parse(bytes)) !== JSON.stringify(record)) throw new Error()
  const checksum = createHash('sha256').update(bytes).digest('hex')
  const verify = `test "$(openssl dgst -sha256 -r '${file}' | cut -d' ' -f1)" = '${checksum}'`
  if (action === 'check') {
    remote(verify)
    return
  }
  if (record.expiresAt <= Date.now()) throw new Error()
  const tmp = '.transfer-' + randomBytes(16).toString('hex')
  const guard = action === 'install' ? `test ! -e '${file}'` : `test -f '${file}'`
  // A fresh public key keeps the verifier out of the management command history.
  const key = remote(`${guard}
mkdir -m 700 '${tmp}'
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out '${tmp}/key' 2>/dev/null
openssl pkey -in '${tmp}/key' -pubout`)
  const next = '.pending-' + randomBytes(16).toString('hex')
  try {
    const encrypted = publicEncrypt({ key, oaepHash: 'sha256' }, Buffer.from(bytes)).toString('base64')
    remote(`set -C
trap 'rm -f "${next}"' EXIT
printf '%s' '${encrypted}' | openssl base64 -d -A | openssl pkeyutl -decrypt -inkey '${tmp}/key' -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 > '${next}'
test "$(openssl dgst -sha256 -r '${next}' | cut -d' ' -f1)" = '${checksum}'
python3 -c 'import os; s=os.stat("."); os.chown("${next}",s.st_uid,s.st_gid)'
${guard}
mv -f -- '${next}' '${file}'
${verify}`)
  } finally {
    remote(`rm -f '${tmp}/key'
rmdir '${tmp}'`)
  }
}

try {
  main(process.argv.slice(2))
  console.error('Remote client operation verified.')
} catch {
  console.error('Client operation failed. Verify the registry before retrying. Usage: ec2-record (install|check|rotate|revoke) LOCAL_CLIENTS_DIR ID')
  process.exitCode = 1
}
