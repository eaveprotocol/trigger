![Eave Provider Kit](docs/assets/header.svg)

# Eave Trigger

Watch spot and perpetual markets on HyperCore, discover V1 strategies on HyperEVM and simulate the next eligible action. The CLI runs without a wallet. It never signs messages or submits orders.

**Provider Kit 0.12.1** · [V1 contracts](https://github.com/eaveofficialteam/contract) · [Deployment record](https://github.com/eaveofficialteam/contract/blob/main/releases/unified-999.json) · [Runtime fingerprints](unified-pins.json)

## First run

Use Node.js 24.14 or later. Open a terminal in this repository or the extracted kit. The CLI needs no package installation.

```sh
node eavefi-trigger.mjs --setup
npm test
node eavefi-trigger.mjs --mainnet
```

The first command checks your environment offline. The last reads a live market snapshot. Direct CLI queries default to HyperEVM mainnet. Library callers should pass `chainId: 999` explicitly.

## Follow the V1 factory

The unified monitor checks chain **999**, factory `0x6CBEe73446Ad1B047dFABBF653c7C1b7764E57C6`, starting block **54587082** and the runtime code of all six contracts. Replace the example address with the **public address** that would submit the transaction. Caller permissions affect the simulation.

```sh
node eavefi-trigger.mjs --mainnet --candidate unified --caller 0x1111111111111111111111111111111111111111 --max-gas 800000 --follow
```

Omit `--follow` for one pass. Keep the process running to retain its cursor. Stop with Ctrl+C.

| Output | How to read it |
| --- | --- |
| `catchingUp: true` | The monitor is still scanning events. An empty result is expected. |
| `tracked` | Number of strategies currently tracked by the monitor. |
| `waiting-if` or `waiting-and` | A condition still needs to match. |
| `gas-limit` | The estimate exceeds the configured ceiling. |
| `simulated` | The call succeeded against the sampled state. No transaction was sent. |

A provider that submits transactions needs a separate signing integration. Recheck the caller, intent, market state and gas estimate immediately before submission. Check HyperCore fills and outstanding settlement before retrying.

## Watch a local plan

The [example](examples/strategy.mainnet.json) uses live market data and saves matches under `~/.quill`. File commands take their network from the plan. Leave `--mainnet` off these commands.

```sh
npm run example
node eavefi-trigger.mjs --history examples/strategy.mainnet.json
node eavefi-trigger.mjs --list
```

Press Ctrl+C to pause the watch. Run `npm run example` again to resume. Local records expire seven days after a watch ends.

## Inside the kit

| Component | Responsibility |
| --- | --- |
| [CLI](eavefi-trigger.mjs) | Parse commands and select a network |
| [Factory monitor](factory.mjs) | Track events and recheck strategies |
| [Unified monitor](unified-monitor.mjs) | Evaluate market conditions for the next action |
| [RPC client](onchain.mjs) | Read market data and simulate calls |
| [Watch files](watch.mjs) | Resume local watches and read their history |

## Build from the source repository

```sh
npm ci --prefix tools --ignore-scripts
npm run build
node dist/eavefi-trigger.mjs --setup
```

The [source repository](https://github.com/eaveofficialteam/trigger) includes the build tools. The build produces a standalone CLI and `dist/eavefi-provider-kit.zip`. Only files on the release list enter the archive. Chain 998 fixtures support offline regression tests.
