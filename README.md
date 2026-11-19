# @latch/js

Latch browser SDK: reads feature flags for a signed-in user.

[Latch](https://latch.inkress.com) is feature flags you can hand to the whole team.

## Install

The package isn't on npm yet. Install it from GitHub:

```sh
pnpm add github:inkress/latch-js
```

## Use

```ts
import { createLatchClient } from "@latch/js";

const latch = createLatchClient({ clientKey: "cli-…", signedContext: signedContextFromYourServer });
const on = latch.boolVariation("new-checkout", false);
```

The user's context is signed by your server (`signContext` in `@latch/node`), so the browser can't change who it claims to be.

## Develop

```sh
pnpm install
pnpm typecheck
pnpm test
```

## License

MIT
