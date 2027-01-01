/** Files that commonly hold credentials. They are never read. */
const SECRET = [
  /(^|\/)\.env(\.(?!example$|sample$|template$|dist$|defaults$)[^/]+)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx)$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /(credentials|secrets?|service[-_]?account)[^/]*\.(json|ya?ml)$/i,
  /(^|\/)\.(npmrc|pypirc|netrc|htpasswd)$/i,
];

export function isSecretPath(path: string): boolean {
  return SECRET.some((r) => r.test(path));
}
