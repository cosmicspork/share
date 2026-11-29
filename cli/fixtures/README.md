# Contract vectors

`contract-vectors.json` is the caller-context test vectors of Tracon's plugin
contract v1, copied verbatim from `cosmicspork/tracon`
(`node/tests/fixtures/plugin_contract/jira-review.json`, itself
`cosmicspork/jira-review@e8e81356`). `cli/contract.test.ts` holds
`cli/contract.ts` to them, so share's verifier agrees with the node and the
other plugins on the bytes a context is signed over. When the wire format
changes, replace the file with the new one and name its commit here.
