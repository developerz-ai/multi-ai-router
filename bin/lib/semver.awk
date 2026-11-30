# Semver 2.0.0 precedence for awk, shared by bin/verify-version and bin/bump: prepend this
# file's text to an awk program and call cmp(U, V) — negative, zero or positive.
#
# Full semver precedence (spec §11), not numeric triples: on equal cores a
# pre-release sorts before its final (§11.3), and pre-release identifiers
# compare one by one (§11.4) so rc.1 ascends into rc.2.
function cmpcore(U, V,   X, Y, i) {
  split(U, X, ".")
  split(V, Y, ".")
  for (i = 1; i <= 3; i++) {
    if (X[i] + 0 < Y[i] + 0) return -1
    if (X[i] + 0 > Y[i] + 0) return 1
  }
  return 0
}
function cmppre(A, B,   PA, PB, n, m, i, a, b, an, bn) {
  n = split(A, PA, ".")
  m = split(B, PB, ".")
  for (i = 1; i <= n && i <= m; i++) {
    a = PA[i]; b = PB[i]
    an = a ~ /^[0-9]+$/; bn = b ~ /^[0-9]+$/
    if (an && bn) {
      if (a + 0 < b + 0) return -1
      if (a + 0 > b + 0) return 1
    } else if (an != bn) {
      # Numeric identifiers always have lower precedence than alphanumeric.
      return an ? -1 : 1
    } else if (a != b) {
      return a < b ? -1 : 1
    }
  }
  # A larger set of identifiers wins when every shared one is equal.
  if (n != m) return n < m ? -1 : 1
  return 0
}
function cmp(U, V,   up, vp, r) {
  up = index(U, "-"); vp = index(V, "-")
  r = cmpcore(up ? substr(U, 1, up - 1) : U, vp ? substr(V, 1, vp - 1) : V)
  if (r != 0) return r
  if (up && !vp) return -1
  if (!up && vp) return 1
  if (!up) return 0
  return cmppre(substr(U, up + 1), substr(V, vp + 1))
}
