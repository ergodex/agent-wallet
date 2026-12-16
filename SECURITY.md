# Security

This package holds a key and signs transactions. If you find a way to make it do what it should not,
please tell us before you tell anyone else.

## How to report

Write to **hello@ergodex.io** with "agent wallet security" in the subject. English or Russian.

Please include:

- what you found and what an attacker gains from it;
- the version (`ergodex-agent-wallet version`) and how you run it (stdio or HTTP, the Node.js version,
  the operating system);
- steps or a small test that shows it. A failing test against this repository is the best report.

Never send a recovery phrase, a keystore, a password or a token, yours or anyone's. We will not ask
for one.

We read every report, tell you what we found, and name you in the changelog when the
fix ships, if you want that. Please give us a reasonable time to ship a fix before you publish.

Do not test against wallets or funds that are not yours. The tests in this repository show how to
try an attack with throwaway keys and a fake endpoint, without the network.

## What counts

Anything that breaks a promise of the [safety model](README.md#the-safety-model). For example:

- a transaction signed outside the owner's limits, in dry run, while stopped, or with a broken seal;
- a transaction signed that pays an address other than the wallet, the route's venues and the fees;
- a limit or the sweep address changed without the password at a terminal;
- the key, the recovery phrase or the password reaching an answer, a log line, an error or a file
  other than the keystore;
- the HTTP server answering without the token, or on an address that is not loopback;
- a keystore or policy file accepted with permissions it should refuse.

## What is known and by design

These are limits of a hot wallet, stated in the README, not vulnerabilities:

- A program that runs as the same OS user as the wallet (an AI app with a shell included) can read the
  keystore and the password file in live mode.
- The wallet cannot judge the market price. A trade inside the owner's limits can lose money.
- The ERG value of a token the wallet gives comes from the endpoint's quote.
- The endpoint and ErgoScan see the wallet's address.

## Supported versions

The latest release gets fixes. The hosted endpoint `mcp.ergodex.io` is not part of this repository;
reports about it go to the same address.
