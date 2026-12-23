# @sf-devops-kit/core

The engine behind `sf noctan`: delta, overwrite guard, missing pieces, test selection and the
activity log, with no command line attached, so the sf plugin, the GitHub Action and a VS Code
extension can share it.

```js
import { check, formatCheck, SalesforceOrg } from '@sf-devops-kit/core';

const org = await SalesforceOrg.connect(connection, orgId, 'uat'); // a @salesforce/core Connection
const result = await check({ root: process.cwd(), org, orgLabel: 'uat' });
console.log(formatCheck(result));
```

Operations: `check`, `deploy`, `retrieve`, `backup`, `takeBaseline`, `init`, `showLog`. Each writes to
`.sf-devops-kit/activity.jsonl`. The org is reached only through the `OrgClient` interface
(`src/org.ts`), so tests and other front ends can pass their own.

`npm test` builds and runs the tests against a fake org; no Salesforce org is needed.
