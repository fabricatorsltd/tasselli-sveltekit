# Changelog

All Kit packages share one version. Before 1.0 a minor release may break and a patch release never does; every
breaking minor release carries a migration note.

## 0.1.0-pre.1 (unreleased)

First prerelease.

### @fabricatorsltd/sveltekit-presentation

| Subpath | Runtime | Surface |
| --- | --- | --- |
| `/time` | Workers-safe | `parseInstant`, `isInstant`, `compareInstants`, `formatInstant`, `formatTime`, `formatDay`, `formatWallClock`, `formatUtc`, `isTimeZoneId`, `browserTimeZone`, `usePresentation`, `defaultPresentation` |
| `/locale` | Workers-safe | `chosenLocale`, `syncLocaleCookie`, `localeToApply`, `localeSwitchKey`, `localeCookieDefaults` |
| `/presentation` | Workers-safe | `presentationFor`, `presentationSettingsIssues`, `assertPresentationSettings`, `InvalidPresentationSettings` |

Foundation wire range: presentation `>=0.22.0` (`x-locale`, `x-timezone`).

### @fabricatorsltd/sveltekit-bff

| Subpath | Runtime | Surface |
| --- | --- | --- |
| `/config` | Workers-safe | `defineBffConfig`, `bffConfigFromPlatform`, `BffConfigurationError`, `environmentNames`, `defaultContextCookie` |
| `/config/node` | Node-only | `bffConfigFromEnv` |
| `/trace` | Workers-safe | `traceFromRequest`, `childTraceparent`, `visibleTraceId`, `quietly`, `isTraceId` |
| `/testing` | Workers-safe | `requestEvent`, `fakeSend`, `foundationContract`, `foundationErrorBody`, `foundationErrorResponse`, `foundationSuccessResponse`, `errorType`, `randomTraceId` |

Foundation wire ranges: trace `>=0.22.0` (`traceparent`, `X-Fabricators-TraceId`), presentation `>=0.22.0`. The
`/testing` contract fixtures describe Foundation 0.27.0 and were written from its documentation and serializer
types, not captured from a running host.

### @fabricatorsltd/sveltekit-tools, @fabricatorsltd/sveltekit-seo

Placeholder packages are private until they expose a public API.
