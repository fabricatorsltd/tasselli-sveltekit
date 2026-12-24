import { defineConfig } from 'vitest/config';
import { sourceAliases } from '../scripts/source-aliases.mjs';

// Run by `npm run test:contract`, which starts the Tasselli host first; never part of `npm test`.
export default defineConfig({
  resolve: { alias: sourceAliases() },
  test: {
    root: import.meta.dirname,
    include: ['*.contract.test.ts'],
    // The email confirmation cases need a Tasselli 0.30 host, the account change cases a 0.36 host in FreshFactor mode, the
    // webhook control cases a 0.38 host that verifies endpoints, the device key approval cases a 0.39 host that registers it,
    // the every request cases a 0.39 host that checks each request: scripts/contract.mjs sets the mode for such a run.
    exclude: [...(process.env.CONTRACT_EMAIL_MODE ? [] : ['email-codes.contract.test.ts']), ...(process.env.CONTRACT_ACCOUNT_CHANGE ? [] : ['account-change.contract.test.ts']), ...(process.env.CONTRACT_WEBHOOK_CONTROL ? [] : ['webhook-control.contract.test.ts']), ...(process.env.CONTRACT_DEVICE_KEY_APPROVAL ? [] : ['device-key-approval.contract.test.ts']), ...(process.env.CONTRACT_EVERY_REQUEST ? [] : ['every-request.contract.test.ts'])],
    testTimeout: 60_000,
    fileParallelism: false,
  },
});
