# bridge

The live bridge between the Companion extension and a running `seleniumbase-rs`,
`sbrs-mcp`, or `seleniumbase-rs-web` local process.

## Files

- `feature.json` enables `background.ts`, `view.ts`, and declares the optional `nativeMessaging` permission.
- `background.ts` handles `bridge/status`, `bridge/config`, `bridge/connect`, `bridge/disconnect`, `bridge/ping`, and `bridge/send-steps`, persisting configuration in `chrome.storage.local` and session status in `chrome.storage.session`.
- `view.ts` registers the `Bridge` tab in `src/ui/registry.ts`.
- `src/shared/bridge.ts` validates endpoint URLs (loopback `http://`/`ws://` by default, rejecting non-loopback plaintext URLs unless opted in) and native host names.
