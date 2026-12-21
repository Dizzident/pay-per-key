# The rerandomized-swap mint (cashubtc/nutshell PR #1220, NUT-03 PR #463) at
# SatsAndSports/nutshell b7e5bf0e8130bae96dc0ec98b5da68243a440177, built by
# scripts/build-rr-mint.sh. This is upstream's Dockerfile at that commit
# (unchanged by the PR) with one deviation: breez-sdk-spark 0.17.2, pinned in
# its poetry.lock, has been removed from PyPI, so the pin moves to ^0.25.0 and
# the lock is refreshed (poetry 2 `lock` keeps every other locked version).
# The module is only imported; the FakeWallet backend never uses it. No
# source file of the PR is changed.
FROM python:3.10-slim
RUN apt-get update
RUN apt-get install -y curl python3-dev autoconf g++
RUN apt-get install -y libpq-dev
RUN apt-get install -y build-essential automake pkg-config libtool libffi-dev
RUN curl -sSL https://install.python-poetry.org | python3 - --version 2.3.2
ENV PATH="/root/.local/bin:$PATH"
WORKDIR /app
COPY . .
RUN sed -i 's/^breez-sdk-spark = "\^0.17.2"$/breez-sdk-spark = "^0.25.0"/' pyproject.toml && grep -q '^breez-sdk-spark = "^0.25.0"$' pyproject.toml
RUN poetry config virtualenvs.create false
RUN poetry lock && poetry install --without dev --no-root
