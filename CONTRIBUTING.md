# Contributing to Eave Trigger

Use the Node version in `.nvmrc`. Run `npm test` for offline tests. Build the kit with the commands in the [README](README.md) and run the same suite from the extracted ZIP.

Keep local watches, credentials, private RPC URLs and logs out of commits. Include a regression test for changes to the event cursor, condition evaluation or caller checks. Preserve the read-only CLI boundary.

For deployment updates, compare the chain ID, factory address, start block and runtime fingerprints with the [contract release](https://github.com/eaveofficialteam/contract/tree/main/releases). Review the source and downloadable kit together.
