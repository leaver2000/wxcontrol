#!/bin/sh
# Build wheels for torch_time and torch_spa (leaver2000) into $1, without their declared dependencies.
# Works around, at the pinned commits:
#   - torch_spa's pyproject reads dependencies from a requirements.txt that is not in the repo;
#   - setuptools refuses torch_spa's flat layout (assets/ looks like a second package);
#   - torch_time pins torch==2.6.0 and numpy==2.2.4 exactly, which would downgrade NumPy.
# torch itself is installed separately (CPU wheels: --index-url https://download.pytorch.org/whl/cpu).
set -eu
OUT=${1:?usage: build_torch_spa.sh WHEEL_DIR}
TORCH_TIME_REF=${TORCH_TIME_REF:-32fbd5f96dd4f7b68caab4618a5d1cbf8a5c46d2}
TORCH_SPA_REF=${TORCH_SPA_REF:-fb9da6bfa351fc739ebd0116f067547f2d25211b}
TMP=$(mktemp -d)
for r in "torch_time:$TORCH_TIME_REF" "torch_spa:$TORCH_SPA_REF"; do
  n=${r%%:*}; ref=${r#*:}
  git clone -q "https://github.com/leaver2000/$n" "$TMP/$n"
  git -C "$TMP/$n" checkout -q "$ref"
  ( cd "$TMP/$n"
    mkdir -p tests docs
    : > requirements.txt; : > tests/requirements.txt; : > docs/requirements-stubs.txt; : > docs/requirements-lint.txt
    printf '\n[tool.setuptools]\npackages = ["%s"]\n' "$n" >> pyproject.toml
    SETUPTOOLS_SCM_PRETEND_VERSION=0.0.0 pip wheel -q --no-cache-dir --no-deps --no-build-isolation -w "$OUT" . )
done
rm -rf "$TMP"
