# ElizaOS agent on Stuntman

The Stuntman plugin gives an Eliza agent practice actions on Robinhood Chain (practice a transaction, balances, takes, status, practice money) and tells it in context that it is practicing. Nothing is broadcast.

Try the actions without installing Eliza:

```bash
npx stuntman init --new --eth 1
npx stuntman rpc            # in its own terminal
npm install
npm run check
```

In your Eliza project, `npm install stuntman` and add the plugin to your character, as in `character.json` here, or in code:

```js
import { stuntmanPlugin } from 'stuntman/eliza';
// character: plugins: [stuntmanPlugin], settings: { secrets: { STUNTMAN_ENDPOINT: 'http://127.0.0.1:8545' } }
```

Use a witness endpoint from `npx stuntman witness` for a public record.
