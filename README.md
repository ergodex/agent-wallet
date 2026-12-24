# ErgoDEX agent wallet

Give an AI agent its own small wallet on [ErgoDEX](https://ergodex.io), the DEX on the
[Ergo](https://ergoplatform.org) blockchain. You put in a little ERG and set limits. The agent
trades inside them: swaps, limit orders, DCA plans, stops, LithosDex V2 orders, liquidity. It cannot
raise a limit, and it has no tool that pays an address of its choosing.

- **Its own key, your limits.** The wallet signs by itself, so the agent can work while you sleep.
  Every limit is checked in code, outside the model: a prompt cannot talk its way past one.
- **It checks every transaction itself** before it signs: what leaves the wallet, where it goes, and
  the price against the pool, position, bank or order box the transaction spends.
- **Dry run by default.** It builds and checks, and signs nothing, until you turn live mode on.
- **Works with any MCP client**: Claude Desktop, Claude Code, Grok Build and others over stdio, or
  over HTTP with a token for apps that take a URL.
- **Small and readable.** One dependency (the Ergo signer, pinned to an exact version; see
  [how the key is kept](#how-the-key-is-kept)). No telemetry.

This is a hot wallet: its key sits on your machine so that it can sign without you. Fund it with
what you can afford to lose, and read [the safety model](#the-safety-model) first.

## How it works

```
AI app  --MCP-->  agent wallet (your machine)  --HTTPS-->  mcp.ergodex.io
                  checks, limits, signature               reads the market, builds
                  key and limits on disk                  unsigned transactions
```

The hosted ErgoDEX MCP at `https://mcp.ergodex.io` reads the market and builds unsigned
transactions. It never sees a key. The wallet on your machine asks it for a transaction, reads that
transaction itself, applies your limits, and only then signs and sends it. Balances and a second
look at the chain come from the public [ErgoScan API](https://api.ergoscan.me/docs).

## Start in 60 seconds

You need [Node.js](https://nodejs.org) 24 or 26 (22 works too) on Linux or macOS. On Windows, use
WSL.

**1. Install**

```bash
npm install -g ergodex-agent-wallet
```

Or from the source, when you want to read what you run:

```bash
git clone https://github.com/ergodex/agent-wallet
cd agent-wallet
npm ci
npm install -g .
```

**2. Create the wallet and set limits**

```bash
umask 077
openssl rand -base64 32 > ~/.ergodex-agent-wallet.pass

ERGODEX_WALLET_PASSWORD_FILE=~/.ergodex-agent-wallet.pass \
  ergodex-agent-wallet wallet create \
  --owner <your own Ergo address> \
  --max-erg-per-tx 1 --max-erg-per-day 5
```

It prints one line: the new wallet's address. The key is stored encrypted in
`~/.ergodex-agent-wallet`, and the limits are sealed into the same file. `--owner` is the only
address the wallet can ever be emptied to, and it cannot be changed later.

Now write down the 24 words, before any ERG goes in. The command asks for the keystore password:
paste the content of the password file.

```bash
ergodex-agent-wallet wallet export
```

**3. Fund it** with a little ERG from your own wallet: a few ERG is plenty to try it. Each
swap costs 0.002 ERG in network fees, an order or a cancel 0.001 ERG.

**4. Connect your AI app**

Claude Desktop (`claude_desktop_config.json`), Grok Build (`mcp.json`) and most other clients:

```json
{
  "mcpServers": {
    "ergodex-wallet": {
      "command": "ergodex-agent-wallet",
      "args": ["stdio"]
    }
  }
}
```

Claude Code:

```bash
claude mcp add ergodex-wallet -- ergodex-agent-wallet stdio
```

If the app cannot find the command, give it the full path that `command -v ergodex-agent-wallet`
prints.

**5. Try it in dry run.** Ask the agent:

- What is my wallet's status and what are my limits?
- Swap 0.5 ERG to SigUSD.
- Make a DCA plan: 0.8 ERG into RSN, in 4 parts, one every hour.
- Sell 5 ERG for SigUSD in 5 parts, an hour apart, only while ERG's daily RSI 14 is above 70.

In dry run each action is built and checked, and the answer says what it would do. Nothing is
signed.

**6. Go live** when you are ready. Add two settings to the app's config:

```json
"env": {
  "ERGODEX_AGENT_MODE": "live",
  "ERGODEX_WALLET_PASSWORD_FILE": "/home/you/.ergodex-agent-wallet.pass"
}
```

From now on the wallet signs what passes its checks and your limits. Read the next section before
you do this with an app that has a shell on your machine.

## The safety model

### What it checks before every signature

1. **The emergency stop is off.** It is read before the action, again after the network checks, and
   once more inside the signer.
2. **The action and the tokens are allowed.** Only the action kinds you allowed, and only tokens on
   your allowlist (the ErgoDEX verified list by default, plus ids you add).
3. **Every input is the box it names.** An Ergo box id is the hash of the box's content. The wallet
   hashes each input and data input again and refuses a transaction that describes a box falsely.
4. **The wallet's net change is what was asked.** It gives at most the amount and the declared
   fees, gets at least the quoted minimum, and loses no other token. A swap's outputs may go only to
   the wallet, the network fee, the pools of the route and the receiver named by the protocol's own
   config box. Beside the wallet's own boxes it spends exactly the boxes the action names: a
   transaction that also spends one of your open orders, or any other box, is refused. A cancel spends
   the one order you named, and with a limit order of the old contracts its own fee box.
5. **An order is the pinned contract.** A limit order, stop, smart order or DCA plan must stand
   under the known order contract with this wallet as owner and payout, the exact price, amount and
   expiry asked for, and only the known executors. A stop is read further: its stop price and take
   profit are the prices the agent asked for, its floor is the stop less the slippage (your slippage
   cap bounds it), and the stop is still on the far side of the quoted market, so it does not trigger
   the moment it is placed. A LithosDex V2 order must stand under the pinned V2 order contract of its
   kind with every term as asked (see [LithosDex V2 orders](#lithosdex-v2-orders)).
6. **The price is recomputed.** For a swap, every leg of the route is priced again on the box the
   transaction itself spends, with that venue's own math (see [the price check](#the-price-check)). A
   quote further under that than your slippage cap is refused, and so is one that pays more than the
   box can. What the pools pay must also arrive in this wallet. A route through a venue it cannot price this way is refused unless you allowed it. For a
   change to a V3 position it reads the position box the transaction spends and computes the new
   amounts itself, with the same position math the ErgoDEX app uses. A new V3 position must work in the
   price range that was asked for.
7. **Your limits hold.** ERG per transaction, ERG per 24 hours, transactions per 24 hours, slippage,
   price impact, the DCA price cap. The day's count is written to disk before the signature, so a
   crash counts against the day, never for it. Two processes of one wallet share that count.
8. **The limits are still the ones you sealed.** The policy file is checked against the seal in the
   keystore before each signature. A changed limit breaks the seal and nothing is signed.
9. **The signed transaction is the checked one.** After signing, every input's proof is verified and
   the outputs are compared with the ones that were checked.

A refusal is an answer to the agent with its reason. Nothing is signed.

### The price check

A swap's quote comes from the endpoint. The wallet does not take it on trust: each leg is priced again
on the box the transaction spends (its content proven by its id), and that box must stand under the
venue's pinned contract.

| Venue | What the wallet computes |
| --- | --- |
| V2 Legacy and Full range pools | x * y = k with the pool's own fee |
| Lithos pools | The pool's side fee off the input first, then the curve at its fee, on reserves net of pending fees. Every constant of the pool's tree must be the pinned deployment's, but the two that differ from pool to pool |
| Concentrated (V3) ranges | The position's curve, with the protocol fee read from the V3 config box the transaction reads as a data input |
| SigmaUSD bank | The bank's own mint or redeem quote at the rate of the oracle box the transaction reads, the 2 % fee and the reserve ratio limits included |
| Machina orders | The order box's own fixed price |

A leg on any other venue cannot be priced here and is refused under the default
`--unchecked-venues refuse`. The refusal names the venue and suggests a smaller amount or another
pair, which may route through venues the wallet can price.

The signer is asked to read every input's contract right after the build. A route that spends a box
whose script the bundled signer cannot read is refused at once, before the limits are counted and
before any signature, with the venue named; the same swap with `ergopay: true` (when you allowed
ErgoPay) or another route still works. The signer is asked, not a list of venues, so a newer signer
lifts the refusal by itself.

### What it can never do

- **Pay an address the agent chooses.** There is no send tool. The only way out is `wallet sweep`,
  run by you at a terminal, to the owner address fixed at creation.
- **Change a limit.** No MCP tool writes the policy. Limits change only with `wallet policy-set`, at a
  terminal, with the keystore password and a typed confirmation.
- **Show the key or the 24 words to the agent.** They never appear in an answer, a log line or an
  error. `wallet export` works only at a terminal.
- **Sign in dry run**, or while the stop is on, or with a keystore whose seal is broken.
- **Call the endpoint's raw build or submit tools** on the agent's behalf. The agent gets the
  wallet's own checked actions and the endpoint's read tools (`get_`, `find_`, `list_`), nothing
  else. A tool the endpoint adds under another name is not passed on.
- **Hand out an ErgoPay link**, unless you allowed it. A link is approved by a person in a wallet of
  their own, outside these limits, so it is off until you set `--ergopay yes`.
- **Take the password from an environment variable.** It comes from a file only you can read, from
  a systemd credential, or from your keyboard.
- **Tell the agent where your files are.** Errors that go back to the model carry no local paths.
- **Talk to the endpoint over plain http**, except on the machine itself (a server of your own).

### What it cannot protect you from

- **A bad trade inside your limits.** The wallet cannot know what a token is worth. A thin pool, a
  pushed price or a poor decision by the model can lose money, up to your limits. Keep them small.
- **A wrong price for a token it sells.** Limits are counted in ERG. When the wallet gives a token,
  its value in ERG comes from the ErgoDEX endpoint's quote (a sale for ERG counts at least what its
  pools pay). The pool price check does not depend on that quote, but the ERG count of a token sale
  does: an endpoint that lies could route a token through a bad pool of its own and call it cheap. For
  tokens the limits hold as far as the endpoint is honest, so keep small amounts of them here too.
- **An unfair order price.** A swap's price is recomputed from the pool. An order is different:
  ErgoDEX's executor fills it later, and the wallet cannot know the price then. The guaranteed
  minimum of a smart order and the price cap of a DCA plan come from the endpoint's quote. A stop's
  floor is tied to the stop you asked for and to your slippage cap, but "the market has not crossed
  the stop yet" is judged with the market price the endpoint quotes. A LithosDex V2 order's minimum
  is held to what the hub pools pay now, within your slippage cap, but a Lithos block fills it later
  at that block's price. In every case the wallet checks that the order is the pinned contract with
  exactly those terms and only the known executors. It does not check that the terms are a fair
  price.
- **A stolen or shared machine.** In live mode the keystore and its password are both on the
  machine. Whoever can read your files, or run commands as your user, owns the wallet. This includes
  an AI app with a shell: Claude Code and similar tools can read the password file and the
  keystore, so no limit in code holds against them. With such an app, stay in dry run, or run the
  wallet under a separate OS user and connect over HTTP (see [HTTP mode](#http-mode)).
- **A lost keystore without the 24 words.** There is no recovery besides the words.
- **ErgoPay links, once you allow them.** They are off by default. With `--ergopay yes` an action
  called with `ergopay: true` returns a link for a person to approve in a mobile wallet. That is a
  signature by you, in your own wallet, outside these limits: the agent could hand you a transaction
  this wallet would have refused. Read it in the wallet before you approve it.
- **Dust.** Anyone can send boxes and tokens to the wallet's address. With 500 boxes or more, or more
  than 100 different tokens, `wallet sweep` refuses. The funds are safe: restore the 24 words in a
  regular wallet and move them there.

Run one server per wallet. Two processes on the same wallet directory do not lock the day's count
against each other.

## Limits

Set at creation, changed with `wallet policy-set`. Defaults in the last column.

| Flag | Meaning | Default |
| --- | --- | --- |
| `--owner` | The address `wallet sweep` pays. Creation only | none |
| `--max-erg-per-tx` | Most ERG one transaction may take out of the wallet, tokens valued in ERG | 1 |
| `--max-erg-per-day` | Most ERG in any 24 hours | 5 |
| `--max-tx-per-day` | Most transactions in any 24 hours | 20 |
| `--max-slippage-bps` | Highest slippage the agent may ask for (100 = 1 %). Also the room under a stop: a stop needs 200 or more | 100 |
| `--max-price-impact-bps` | Highest price impact of a swap | 300 |
| `--max-dca-cap-bps` | Loosest price cap of a DCA plan | 2500 |
| `--actions` | Allowed kinds: `swap,limit,cancel,dca,stop,smart,pool`. A LithosDex V2 order counts as `swap`, `dca` or `limit` | all |
| `--verified` | Allow the ErgoDEX verified token list: `yes` or `no` | yes |
| `--tokens` | More tokens: `<id>:<decimals>,...` | none |
| `--pools` | When set, a swap may spend only these pools (by pool id) | any |
| `--unchecked-venues` | A route leg on a venue the wallet cannot price from the boxes the transaction spends: `refuse` or `allow` | refuse |
| `--ergopay` | ErgoPay links for a person to sign outside these limits: `yes` or `no` | no |
| `--endpoint` | The MCP endpoint that builds transactions. Must be https (plain http only on `127.0.0.1`, `::1` or `localhost`) | `https://mcp.ergodex.io` |
| `--ergoscan` | The ErgoScan API | `https://api.ergoscan.me` |

To change limits:

```bash
ergodex-agent-wallet wallet policy-set --max-erg-per-tx 2 --max-erg-per-day 10
```

It shows the old and new limits, asks for the keystore password (paste the content of your password
file) and for the new fingerprint typed back. Restart the AI app's connection afterwards.

`ergodex-agent-wallet wallet policy` shows the limits. `ergodex-agent-wallet wallet check` verifies
the files, the password and the seal.

## Stop and sweep

**Stop** at once, from any shell:

```bash
ergodex-agent-wallet stop
```

Every action is refused while the file `STOP` exists in the wallet directory. Creating that file by
hand does the same. Open orders stay on chain: cancel them with the agent after you resume, or sweep.

**Resume** asks you at a terminal to type `RESUME`:

```bash
ergodex-agent-wallet resume
```

**Sweep** everything back to the owner address:

```bash
ergodex-agent-wallet wallet sweep
```

It needs a terminal, shows what it will move, asks for a typed confirmation and the password, and
sends one transaction with all ERG and tokens to the `--owner` address. It reads the wallet's boxes
from ErgoScan, so it works when the ErgoDEX endpoint is down. Funds locked in open orders or
liquidity positions are not in the wallet's boxes: cancel or withdraw those first. A wallet created
without `--owner` cannot be swept by this command; restore its 24 words in a regular wallet instead.

## Back up the 24 words

```bash
ergodex-agent-wallet wallet export
```

It works only at a terminal, asks you to type `EXPORT` and the password, and prints 24 numbered
words. Write them on paper. They are a standard BIP39 phrase with the EIP-3 path
`m/44'/429'/0'/0/0` and no passphrase: any Ergo wallet that follows EIP-3 restores the same first
address from them. Clear the terminal's scrollback afterwards.

To move an existing phrase into an agent wallet, `wallet import` asks for it at the terminal. It is
never read from the command line.

Back up the words, not the files: the keystore is useless without its password.

## HTTP mode

For an AI app on another machine, an app that only takes a URL, or an app with a shell on your
machine that you want to keep away from the key.

```bash
umask 077
openssl rand -hex 32 > ~/.ergodex-agent-wallet.token

ERGODEX_AGENT_HTTP_TOKEN_FILE=~/.ergodex-agent-wallet.token \
  ergodex-agent-wallet serve-http
```

It listens on `127.0.0.1:4620`, path `/mcp`, and speaks MCP Streamable HTTP without sessions. Every
request must carry `Authorization: Bearer <token>`; the token is compared in constant time. It
refuses to listen on anything but a loopback address.

It takes 120 requests a minute, one tool call at a time. An app on the same machine connects to
`http://127.0.0.1:4620/mcp`. Claude Code, for example:

```bash
claude mcp add --transport http ergodex-wallet http://127.0.0.1:4620/mcp \
  --header "Authorization: Bearer $(cat ~/.ergodex-agent-wallet.token)"
```

For an app elsewhere, put an HTTPS reverse proxy in front and give the app the proxy's URL and the
same header. [`examples/Caddyfile`](examples/Caddyfile) is a working start. The app must be able to
send an `Authorization` header; the wallet takes the token nowhere else.

HTTP alone does not hide the key from an app that runs as your user: it can still read your files.
For the limits to really hold against such an app, run the server under an OS user of its own, so
the app can reach the wallet only through the token.
[`examples/ergodex-agent-wallet.service`](examples/ergodex-agent-wallet.service) is a systemd unit
that does this, with the password and the token as systemd credentials, and
[`examples/wallet-admin.sh`](examples/wallet-admin.sh) runs the owner's commands as that user. Both
are examples to adapt, not installers.

Whoever holds the token can trade inside your limits. Treat it like a password.

## What the agent sees

| Tool | What it does |
| --- | --- |
| `agent_status` | The wallet, the mode, the limits and what is left of them today |
| `wallet_balance` | ERG and tokens, confirmed and once the waiting transactions confirm, read from ErgoScan |
| `wallet_ledger` | What this agent signed, and the wallet's last transactions on chain |
| `swap` | Market swap through Smart Route, one transaction |
| `limit_order` | A limit order at a price or better |
| `stop_order` | A stop, or an OCO with a take profit (needs a slippage cap of 200 bps or more) |
| `protected_buy` | A market buy and its stop (or OCO) in one transaction; needs both action kinds, `swap` and `stop` |
| `smart_order` | A large swap filled venue by venue with a guaranteed minimum |
| `dca_plan` | An amount sold in equal parts on a schedule, or, with `conditions`, only while they hold (RSI, moving averages, price) |
| `lithos_order` | A LithosDex V2 protected swap: filled in a Lithos block's batch, never under its minimum |
| `lithos_twap` | A LithosDex V2 TWAP stream: an amount sold in equal chunks over Lithos blocks, each with its own floor |
| `lithos_limit_order` | A LithosDex V2 partial limit: rests until Lithos blocks fill it at the price or better |
| `cancel_order` | Cancel one of the wallet's open orders; a LithosDex V2 order with `venue: "lithos-v2"` |
| `pool_create` | Open a Full range pool |
| `pool_deposit`, `pool_redeem` | Add or withdraw Full range liquidity |
| `v3_position` | Open a Concentrated (V3) liquidity position |
| `v3_positions` | The wallet's own V3 positions: range, amounts, uncollected fees, what can be done now |
| `v3_collect` | Collect the fees of a V3 position; it stays open with the same amounts |
| `v3_adjust` | Add liquidity to or remove liquidity from a V3 position |
| `v3_close` | Close a V3 position: everything it holds back to the wallet, its key burnt |

Plus the read tools of the ErgoDEX endpoint as they are: quotes, pools, tokens, orders, prices,
transaction status. The same tools work from a shell:

```bash
ergodex-agent-wallet tools
ergodex-agent-wallet call agent_status
ergodex-agent-wallet call swap '{"sell":"ERG","buy":"03faf2cb329f2e90d6d23b58d91bbb6c046aa143261cc21f52fbe2824bfcbf04","amount":"500000000"}'
```

Amounts are raw integers as strings: the amount times 10 to the token's decimals. ERG has 9.

## LithosDex V2 orders

LithosDex V2 orders are filled by Lithos blocks in batches, one price per side. The wallet places
three kinds, each built by the endpoint's `build_lithos_order`, `build_lithos_twap` and
`build_lithos_limit`:

- `lithos_order`, a protected swap: all or nothing, never under its minimum, optionally open to a
  normal block after `publicAfterBlocks` for 0.003 ERG more. Your `swap` action.
- `lithos_twap`, a TWAP stream: `amount` in `chunks` equal parts, at least `intervalBlocks` apart, each
  part with its own floor. Your `dca` action.
- `lithos_limit_order`, a partial limit: rests until it is filled at `price` or better, in up to
  `maxFills` fills. Your `limit` action.

They are your existing action kinds, so no sealed policy changes. Each fill locks a 0.022 ERG
execution fee in the order, and the whole ERG an order locks (the amount, the fees and the payout
boxes) counts against your limits. Placing opens only once a Lithos block has settled a V2 batch;
until then the endpoint refuses and says so.

Before it signs a placement the wallet checks that exactly one output stands under the pinned V2
order contract of the kind asked, that its cancel key (R8) is this wallet's key and its payout and
refund go to this wallet, that the amount, the minimum, the chunks, the price, the fills, the
interval, the expiry, the public fallback, the price drop guard and the pools are exactly the ones
asked or quoted, that the execution fee is the quote's and at most 0.05 ERG a fill, and that the rest
of the transaction is change to the wallet and one network fee. With its own key it then reads the hub
pool boxes the quote names (the V2 and V1 ERG/LIT hubs, or the ErgoDEX pool LithosDex lists for the
pair, each pinned by its NFT) by their ids on ErgoScan, proves each is the box it names and unspent,
prices the order's amount on them, and refuses a minimum further under the best of them than your
slippage cap. A partial limit is held to the market as `limit_order` is.

**Cancel.** `cancel_order` with `venue: "lithos-v2"` takes back a V2 order (a row of
`list_orders`'s `lithosV2Orders`); the default `auto` finds one too. The transaction must spend the
order by its cancel path as its only box that is not the wallet's, and give everything the order
holds back to the wallet, less the network fee and, for a chain past its first hop, its own 0.022 ERG
exit fee. The signer reads a V2 order's contract (ErgoTree version 3, Sigma 6.0) but cannot evaluate
it, so the wallet asks `build_cancel_order` for the transaction's reduced form as well
(`reduced: true`, EIP-19) and its key signs that form. Before the key is opened the reduced form must be the very transaction the wallet
checked, by the id the Ergo node gives it (context variables in the node's order), and every input
must reduce to this wallet's key alone, with no bytes past its end. After signing, every input's
proof is verified as this key's signature of the transaction's bytes, and the signed outputs are
compared with the checked ones. Anything else: refused, nothing signed.

## Telegram link (optional, off by default)

The wallet can tell its owner's Telegram chat about every action and take a `/stop` from there. This
is off unless `ERGODEX_AGENT_LINK` names a directory, and it works only on a machine that also runs
a Telegram bot sharing that directory with the wallet. The ErgoDEX Telegram bot is such a program, and it is
not part of this package, so on your own machine there is nothing to link to today. Without the
setting the `link_telegram` tool is not offered, no file is written, and the `telegram` commands say
that the link is off. The stop file and `ergodex-agent-wallet stop` work without it. With the link
on, `ERGODEX_AGENT_TELEGRAM_BOT` names the bot the owner's link opens.

## Settings

The wallet reads these from the environment. Limits are not here on purpose: they live in the sealed
policy.

| Variable | Default | Meaning |
| --- | --- | --- |
| `ERGODEX_AGENT_WALLET` | `~/.ergodex-agent-wallet` | The wallet directory |
| `ERGODEX_AGENT_MODE` | `dry-run` | `live` lets the key sign |
| `ERGODEX_WALLET_PASSWORD_FILE` | none | The keystore password, a file only you can read. Needed in live mode (or the systemd credential `wallet-password`) |
| `ERGODEX_AGENT_HTTP_TOKEN_FILE` | none | The bearer token for `serve-http`, a file only you can read, 32 characters or more |
| `ERGODEX_AGENT_HTTP_PORT` | `4620` | The port of `serve-http` |
| `ERGODEX_MCP_AUTH` | none | `user:password` for an endpoint behind HTTP Basic auth. The hosted endpoint needs none |
| `ERGODEX_AGENT_LINK` | none | The Telegram link directory (see above) |
| `ERGODEX_AGENT_SIGNER` | `key` | `node` or `none`: see below |

Files that hold a secret must be yours alone (`chmod 600`). The wallet refuses a keystore, password
or token file that others can read, and a wallet directory that others can write. The password is
never read from an environment variable: a variable ends up in app config files and can be read by
other processes of the same user. Without a file, the commands that need it ask at the terminal.

The wallet directory holds `keystore.json` (the encrypted key and the seal), `policy.json` (your
limits), `ledger.json` (the last 24 hours), `history.jsonl` (every transaction it signed) and, when
stopped, `STOP`.

**Other signers.** `ERGODEX_AGENT_SIGNER=node` signs with your own Ergo node's wallet instead of a
key held here; `none` signs nothing and leaves checked unsigned transactions for you. Both take
their address and limits from `ERGODEX_AGENT_*` variables (`ERGODEX_AGENT_ERGOPAY=yes` among them)
and an approval typed at a terminal. Run
`ergodex-agent-wallet help` and see `src/config.ts`.

## How the key is kept

- 24 words from the system's random source (BIP39), derived by EIP-3.
- The keystore holds the entropy encrypted with AES-256-GCM. The key comes from your password by
  scrypt (N = 2^17, about 128 MiB and half a second per unlock). The password must have 12
  characters or more.
- The wallet's address, the derivation path and the fingerprint of your limits are bound into the
  encryption. None of them can be edited without the password.
- The keystore is opened for one signature at a time and the key bytes are zeroed afterwards.
- Signing is done by [ergo-lib](https://www.npmjs.com/package/ergo-lib-wasm-nodejs), the same
  interpreter the Ergo node runs, pinned to an exact version: `0.29.0-alpha-2f840d3`. This is an
  alpha build of ergo-lib (npm tag `alpha`), used on purpose: `0.28.0`, the latest release, cannot
  read ErgoTree version 3 scripts, and the Lithos pools are such scripts, so with it the wallet could
  not sign a route through them. The alpha reads them; the tests sign real Lithos and V3 route builds
  with it offline and verify every proof. It cannot yet evaluate a LithosDex V2 order's script, which
  is why a V2 cancel is signed in its reduced form (see [LithosDex V2 orders](#lithosdex-v2-orders)).
  The version stays pinned exactly until a release reads both.

## Privacy

The wallet talks to the ErgoDEX endpoint and to ErgoScan, and to nothing else. Both see the wallet's
address and your IP address, as any wallet's servers do. There is no telemetry. The log goes to
stderr: a line for each signed transaction, error or fallback, never a secret.

## Upgrade

```bash
npm install -g ergodex-agent-wallet@latest
ergodex-agent-wallet version
```

Then restart the AI app's connection. The wallet directory is not touched by an upgrade, and the
keystore format is versioned. Read [`CHANGELOG.md`](CHANGELOG.md) before a new version signs for
you: a release that changes a check says so there. To stay on a version you have reviewed, install
it by number, for example `ergodex-agent-wallet@0.3.0`.

## Develop

```bash
git clone https://github.com/ergodex/agent-wallet
cd agent-wallet
npm ci
npm test
```

`npm test` compiles the TypeScript sources and runs the tests on the compiled JavaScript: the
keystore, signing with throwaway keys, every check and refusal, the limits, the HTTP server and the
command. No test needs the network and none can spend: no key in the tests has ever been funded.

`npm run build` writes the package to `dist/`. An end-to-end run of the built package against the
live endpoint, in dry run with a throwaway wallet:

```bash
npm ci --ignore-scripts --prefix e2e
ERGODEX_E2E_URL=https://mcp.ergodex.io npm run e2e
```

The checks under [`src/shared`](src/shared) are the ones the ErgoDEX application runs before a person
signs; that folder's README says where each file comes from.

## Security

Found a way to make it sign what it should not? See [`SECURITY.md`](SECURITY.md).

## License

[MIT](LICENSE)
