# Contributing

Bug reports from people running this against real accounts are the most useful thing you can send, especially for Amazon. Please remove credentials and customer data first.

```bash
npm install
npm run typecheck
npm test
npm run build      # wrangler dry run: bundles, uploads nothing
```

Ground rules for a pull request:

- Tests use a mocked `fetch`. Nothing in the test suite may call a real API.
- A tool that changes anything must go through `Confirmer.run()` in `packages/shared/src/confirm.ts`, carry the `WRITE` annotations, and have a test proving that nothing is sent without a valid token.
- A tool that can return customer personal data leaves it out by default.
- If a list can be cut short, the result must say so.
- Link the official API documentation for any new endpoint or field.
