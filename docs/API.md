# GeoSpoof API Documentation

Technical documentation for the GeoSpoof browser extension (Firefox + Chromium + Safari).

## Table of Contents

1. [API Override Summary](#api-override-summary)
2. [Injected Script Architecture](#injected-script-architecture)
3. [Message Types and Payloads](#message-types-and-payloads)
4. [Settings Schema](#settings-schema)
5. [Data Models](#data-models)
6. [External API Integration](#external-api-integration)
7. [Known Limitations](#known-limitations)
8. [Performance Targets](#performance-targets)
9. [Browser Compatibility](#browser-compatibility)

## API Override Summary

All overrides are injected synchronously at `document_start` before any page JavaScript runs.

> **Chromium note:** the tables below describe the page-world content-script
> injection path, which is the default on every engine. Chromium also ships an
> optional **Engine-level Spoofing** mode that also sets the _timezone_ in the
> browser engine through the Chrome DevTools Protocol (`chrome.debugger`), with
> the injected timezone overrides kept as the fallback wherever that doesn't
> reach — see [Engine-level Spoofing (Chromium)](#engine-level-spoofing-chromium).
> It is off by default; geolocation always stays on the injected path.

### Geolocation (`Geolocation.prototype`)

When the browser has no `navigator.geolocation` (Firefox with `geo.enabled` set to `false`), GeoSpoof overrides nothing here or in [Permissions](#permissions-permissionsprototype), and doesn't add the API back. Timezone, locale and WebRTC overrides install as usual.

Overrides are installed on `Geolocation.prototype` (not on the per-window `navigator.geolocation` instance), preserving the WebIDL-specified native descriptor shape (`writable: true, configurable: true, enumerable: true`). This matches native layout: `Object.getOwnPropertyDescriptor(navigator.geolocation, "getCurrentPosition")` correctly returns `undefined` because the method is inherited from the prototype.

**Frames where the browser refuses geolocation.** A `data:` or sandboxed frame, and a cross-origin frame without `allow="geolocation"`, gets `PERMISSION_DENIED` from the browser without a prompt. GeoSpoof keeps that answer instead of handing those frames a position:

- Where `document.featurePolicy.allowsFeature("geolocation")` is false (Chromium), `getCurrentPosition`, `watchPosition` and the geolocation `permissions.query` go to the native methods, which refuse as they do without GeoSpoof.
- In a frame with an opaque origin (`window.origin === "null"`: `data:`, sandboxed; both engines) each request asks the native API first, as "keep the location prompt" does. A refusal reaches the page as the browser gave it. When the embedder delegated geolocation (`allow="geolocation *"`) and the browser grants it, the real position is discarded and the spoofed one delivered, so the real position never reaches the page; the browser's own prompt can appear there, as it would natively. `permissions.query` returns the browser's own state in these frames.
- Firefox exposes no Permissions Policy, so a cross-origin http frame without `allow="geolocation"` still gets the spoofed position there (see [Known Limitations](#known-limitations) #4). It never gets the real one.

Measured in Chromium 160 and Firefox 162 against the same browser without the extension: `data:` and sandboxed `srcdoc` frames answered `PERMISSION_DENIED` as natively, a delegated `data:` frame got a position (the spoofed one) as natively, and `permissions.query` gave the browser's own state (`denied` without a grant; Chromium answers `granted` in a refused `data:` frame once the top page holds a grant, natively too).

Spoofed `GeolocationPosition` and `GeolocationCoordinates` instances are allocated via `Object.create(...)` with values stored in WeakMaps, so they have zero own properties — `Object.getOwnPropertyNames(pos)` returns `[]`, matching native.

| API                                                                                                            | Override Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Geolocation.prototype.getCurrentPosition`                                                                     | Validates `this` and arguments per WebIDL; invalid calls are delegated to the unbound native method so the browser throws its own `TypeError` (correct message + native stack, extension frames scrubbed — see [Argument validation & error fidelity](#argument-validation--error-fidelity-geolocation)). Otherwise returns spoofed coords with 10-50ms realistic delay; serves cached result sub-millisecond when `maximumAge` is honored                                     |
| `Geolocation.prototype.watchPosition`                                                                          | Same argument/`this` validation and native error delegation as `getCurrentPosition`. Otherwise initial callback at 10-50ms; re-fires every 1-2s matching native stationary-device cadence                                                                                                                                                                                                                                                                                      |
| `Geolocation.prototype.clearWatch`                                                                             | Brand-checks `this` (foreign `this` delegated to native for a faithful `TypeError`); clears spoofed watch                                                                                                                                                                                                                                                                                                                                                                      |
| `GeolocationCoordinates.prototype.{latitude, longitude, accuracy, altitude, altitudeAccuracy, heading, speed}` | Accessor getters that read from WeakMap slots for spoofed instances and fall through to native for pristine instances                                                                                                                                                                                                                                                                                                                                                          |
| `GeolocationPosition.prototype.{coords, timestamp}`                                                            | Same accessor pattern as above                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `GeolocationPosition.prototype.toJSON`                                                                         | Returns populated shape from WeakMap slots for spoofed instances, keys in the engine's native serialization order (see [Geolocation toJSON key order](#geolocation-tojson-key-order)); falls through to native for pristine instances                                                                                                                                                                                                                                          |
| `GeolocationCoordinates.prototype.toJSON`                                                                      | Same pattern; returns the seven coordinate fields in the engine's native key order                                                                                                                                                                                                                                                                                                                                                                                             |
| `HTMLGeolocationElement.prototype.position` (Chromium's `<geolocation>` element)                               | While a location is spoofed, each position the element returns is replaced by one built from the spoofed location, the one `getCurrentPosition` delivers, with the browser's fix time; one spoofed object per native one, so reading it twice gives the same object. `null` stays `null`: the element still returns a position only once the browser has granted one. Before the settings arrive it returns `null`. Where the engine has no such element, nothing is installed |

### Argument validation & error fidelity (Geolocation)

`getCurrentPosition`, `watchPosition`, and `clearWatch` reproduce native WebIDL semantics for invalid input instead of silently accepting it:

- **`this` and argument validation.** The override mirrors the WebIDL checks — `this` must implement `Geolocation`, `successCallback` must be callable, `errorCallback` (if present) must be callable, and `options` (if present) must be an object. A call that fails any check (e.g. `getCurrentPosition()`, `getCurrentPosition({})`, `getCurrentPosition(fn, fn, "b")`, or a detached `getCurrentPosition.call({}, fn)`) is **delegated to the unbound native method** so the browser throws its _own_ `TypeError` — correct type, exact per-engine message (e.g. Chrome's `Illegal invocation`), and a native-shaped stack. Validation happens before any permission prompt or location acquisition, so no prompt fires and no real position is requested.
- **No extension-id leak.** Because the injected script runs in `world: "MAIN"`, a thrown error's stack would otherwise carry a `chrome-extension://<id>/…` frame, exposing the extension. The delegating helper strips this script's own frames from the error's stack before rethrowing, leaving a native-equivalent stack (message + page frames only). Detection is restricted to extension-scheme URLs (in Safari, `webkit-masked-url://hidden/`) so page frames are never removed. In Safari the error's own `sourceURL`, `line` and `column` are set to the page's call site too, as when the page calls the native itself. In Safari, a call whose receiver the replaced native refuses (a Date method, a replaced getter, a geolocation method, `Function.prototype.toString`) is handed back to that native, so the error is thrown from the page's own call. An error for a call from `eval` or `new Function` code has no own `sourceURL`, as the engine leaves it.
- **Leak-safe delegation.** Any _valid_ callback is swapped for a no-op before delegating, so even in the spec-impossible case the native call doesn't throw, the page's real callbacks can never receive a real position. Original argument count is preserved so the native message ("1 argument required…" vs a type error) matches exactly.

### Geolocation `toJSON` key order

The `[Default] object toJSON()` serializer emits keys in the interface's WebIDL attribute-declaration order, which is **engine-specific** and is _not_ the prototype's own-property order. Spoofed instances are `Object.create(...)` fakes, so native `toJSON` can't be called on them (it brand-checks and throws), and the order can't be sampled without a real position — so the extension encodes the two known native orders and selects by build target (`__CHROMIUM__` / `__FIREFOX__` / `__SAFARI__`). Where GeoSpoof asks the browser for a position first (preserve-prompt mode, and frames with an opaque origin outside Safari), the position the browser returns is discarded unread.

| Engine family              | `GeolocationCoordinates` order                                              | `GeolocationPosition` order |
| -------------------------- | --------------------------------------------------------------------------- | --------------------------- |
| Blink (Chromium/Edge/etc.) | `accuracy, latitude, longitude, altitude, altitudeAccuracy, heading, speed` | `timestamp, coords`         |
| Gecko (Firefox)            | `latitude, longitude, altitude, accuracy, altitudeAccuracy, heading, speed` | `coords, timestamp`         |
| WebKit (Safari)            | `latitude, longitude, altitude, accuracy, altitudeAccuracy, heading, speed` | `coords, timestamp`         |

Sources:

- Serializer definition (spec): <https://www.w3.org/TR/geolocation/> — added in <https://github.com/w3c/geolocation/commit/09b48e6>
- MDN (documents the observed Blink output): <https://developer.mozilla.org/en-US/docs/Web/API/GeolocationCoordinates/toJSON>, <https://developer.mozilla.org/en-US/docs/Web/API/GeolocationPosition/toJSON>
- Gecko IDL: <https://github.com/mozilla/gecko-dev/blob/master/dom/webidl/GeolocationCoordinates.webidl>, <https://github.com/mozilla/gecko-dev/blob/master/dom/webidl/GeolocationPosition.webidl>
- WebKit IDL: <https://github.com/WebKit/WebKit/blob/main/Source/WebCore/Modules/geolocation/GeolocationCoordinates.idl>, <https://github.com/WebKit/WebKit/blob/main/Source/WebCore/Modules/geolocation/GeolocationPosition.idl>
- Blink intent-to-ship: <https://groups.google.com/a/chromium.org/g/blink-dev/c/JQkvFd0oXUI>

### Permissions (`Permissions.prototype`)

Installed on `Permissions.prototype` preserving native descriptor flags.

| API                                                    | Override Behavior                                                                                                                                      |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Permissions.prototype.query({ name: "geolocation" })` | Returns a prototype-linked `PermissionStatus` with `state: "granted"` when spoofing is enabled. Not overridden when the browser has no geolocation API |
| `Permissions.prototype.query({ name: other })`         | Passthrough to native                                                                                                                                  |

### Date constructor and statics

| API                              | Override Behavior                                       |
| -------------------------------- | ------------------------------------------------------- |
| `Date` (global)                  | Replaced entirely — spoofing-aware constructor          |
| `Date()` constructor (no-arg)    | Passthrough (current time)                              |
| `Date(string)` — local time      | Epoch adjusted by offset difference                     |
| `Date(object)`                   | Converted once, then as for its primitive               |
| `Date(string)` — names its zone  | Passthrough                                             |
| `Date(y, m, d, ...)` — multi-arg | Wall clock read in the spoofed zone                     |
| `Date.parse(string)`             | Same adjustment as constructor                          |
| `Date.now`                       | Behavior passthrough; registered for `toString` masking |
| `Date.UTC`                       | Behavior passthrough; registered for `toString` masking |
| `Date.prototype.constructor`     | Re-pointed to the replacement constructor               |

A wall clock is turned into an instant as ECMA-262's `UTC(t)` does it, and as the engines do: where a transition in the spoofed zone repeats a wall clock (the hour after the clocks go back) it means the earlier instant, and where a transition skips one it is read at the offset before the transition, which lands after the gap. The multi-argument constructor, every local setter and every local date string (`new Date(string)` and `Date.parse`) go through it (`spoofedLocalToUtc` in `timezone-helpers.ts`, `__spoofedLocalToUtc` in the worker payload). A local string's wall clock is the one the string names: the instant the browser parsed it to, at the real offset it was read with, and where the real zone skipped that wall clock, the string's own fields read as UTC say which wall clock it named (`computeEpochAdjustment`, `__computeEpochAdjustment`; `zonedForm` in `src/shared/date-string-zone.ts` writes the designator where each engine's parser reads it). Every local string does the same work for this, whatever the date: the real offsets it needs and the re-reading are read for each string before the gap is decided (`tests/unit/content/parse-cost.test.ts`).

Which strings are local time is the browser's own parser's decision, and V8, SpiderMonkey and JavaScriptCore decide differently. `src/shared/date-string-zone.ts` follows each parser's grammar where it decides the zone (V8's `dateparser`, SpiderMonkey's `ParseISOStyleDate` and `ParseDate`, JavaScriptCore's `parseES5Date` and `parseDate`, with Firefox 140 to 150's character tests and Safari 18's ES5 rules as well as current ones), and tells the engine from strings only one of them accepts. So a string names its zone exactly when the engine reads one in it: `Z`, an offset (also before a parenthesised comment or another word), `UT`, `UTC`, `GMT`, the US abbreviations `EST` … `PDT` in any case, and the ISO date-only forms (`2021`, `2021-11`, `2021-11-07`, `+002021-11-07`), which are UTC. The page and every worker run the same code: the worker payload embeds its source text. `tests/fixtures/date-string-zones.json` records how each engine reads about 3,000 strings, measured by parsing each in two zones, and `date-string-zones-firefox140.json` the strings Firefox 140 reads differently from Firefox 153.

Every argument is converted once, as the browser converts it, and by the realm's own builtins: the multi-argument form hands the page's arguments to that realm's `Date.UTC` (so `null`, `undefined` and missing arguments mean what they mean natively) and reads the result as a wall clock in the spoofed zone; an object argument is converted with one read of its `Symbol.toPrimitive`, or by the realm's `Date.prototype[Symbol.toPrimitive]`; `Date.parse` converts its argument to a string once and parses that string. A conversion that fails throws the browser's error from the realm the call was made in, and nothing is retried. The local setters (`setHours` … `setFullYear`) work the same way through the realm's `setUTC*` twins. In Chromium, the message for an object whose `Symbol.toPrimitive` isn't callable can describe a few kinds of object (functions, boxed primitives, typed arrays, objects with their own `constructor`) differently from the browser. To give that error the object's description, GeoSpoof reads the object's prototype, which the browser doesn't do there.

Years are read as the browser reads them: years before 1 count astronomically (1 BC is year 0), `toString` and `toDateString` print at least four digits with a sign for negative years (`-0001`, `0099`), and dates near either end of the time range, whose spoofed wall clock lies past ±8.64e15, keep their components and round trips. One difference remains there: a date built from components, or given a year with `setFullYear` or `setYear`, whose spoofed wall clock itself lies past either end gives an Invalid Date, where the browser can still give the last valid instants.

The adjustment needs the offset of the zone the realm's own `Date` parses in. Each realm reads that zone once and, on every construction, compares its offset with the realm's `getTimezoneOffset`; where they differ by a minute or more it reads the zone again. That holds in every engine, so a realm whose `Date` another GeoSpoof layer already replaced (a frame patched by the page around it and by its own scripts) keeps local times right after the location changes.

### Date.prototype methods

| API                                    | Override Behavior                                                                                                                                        |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Date.prototype.getTimezoneOffset`     | Negated Intl-based offset for spoofed tz; keeps or drops seconds as the browser does ([details](#sub-minute-historical-offsets))                         |
| `Date.prototype.toString`              | Formatted with spoofed tz name and offset; offset in whole minutes truncated toward zero, as every engine prints it                                      |
| `Date.prototype.toDateString`          | Formatted in spoofed timezone                                                                                                                            |
| `Date.prototype.getYear` / `setYear`   | Annex B, where the browser has them: the spoofed full year minus 1900; `setYear` converts its argument once and sets that year on the spoofed wall clock |
| `Date.prototype.toTimeString`          | Formatted with spoofed offset and tz name; offset in whole minutes truncated toward zero, as every engine prints it                                      |
| `Date.prototype.toLocaleString`        | Timezone injected into options                                                                                                                           |
| `Date.prototype.toLocaleDateString`    | Timezone injected into options                                                                                                                           |
| `Date.prototype.toLocaleTimeString`    | Timezone injected into options                                                                                                                           |
| `Date.prototype.getHours`              | Computed via engine-specific path in spoofed tz                                                                                                          |
| `Date.prototype.getMinutes`            | Computed via engine-specific path in spoofed tz                                                                                                          |
| `Date.prototype.getSeconds`            | Computed via engine-specific path in spoofed tz                                                                                                          |
| `Date.prototype.getMilliseconds`       | Behavior passthrough (timezone-independent)                                                                                                              |
| `Date.prototype.getDate`               | Computed via engine-specific path in spoofed tz                                                                                                          |
| `Date.prototype.getDay`                | Computed via engine-specific path in spoofed tz                                                                                                          |
| `Date.prototype.getMonth`              | Computed via engine-specific path in spoofed tz                                                                                                          |
| `Date.prototype.getFullYear`           | Computed via engine-specific path in spoofed tz                                                                                                          |
| `Date.prototype.setHours(h,m?,s?,ms?)` | Components interpreted in spoofed tz; omitted args preserve current spoofed-zone component; DST-refined                                                  |
| `Date.prototype.setMinutes(m,s?,ms?)`  | Components interpreted in spoofed tz; omitted args preserve current spoofed-zone component; DST-refined                                                  |
| `Date.prototype.setSeconds(s,ms?)`     | Components interpreted in spoofed tz; omitted args preserve current spoofed-zone component; DST-refined                                                  |
| `Date.prototype.setDate(d)`            | Day-of-month interpreted in spoofed tz; time-of-day preserved in spoofed tz; DST-refined                                                                 |
| `Date.prototype.setMonth(m,d?)`        | Month (and optional day) interpreted in spoofed tz; time-of-day preserved; DST-refined                                                                   |
| `Date.prototype.setFullYear(y,m?,d?)`  | Year (and optional month/day) interpreted in spoofed tz; time-of-day preserved; DST-refined; small-year 0-99 literal (not 1900+y) per spec               |
| `Date.prototype.setMilliseconds`       | **Not overridden** — timezone-independent, round-trips natively                                                                                          |
| `Date.prototype.setTime`               | **Not overridden** — absolute UTC epoch write with no timezone interpretation                                                                            |
| `Date.prototype.setUTC*` (all seven)   | **Not overridden** — UTC surfaces, true UTC epoch preserved                                                                                              |
| `Date.prototype.toISOString`           | **Not overridden** — UTC surface, true UTC epoch preserved                                                                                               |
| `Date.prototype.toJSON`                | **Not overridden** — delegates to toISOString, true UTC epoch preserved                                                                                  |
| `Date.prototype.getUTC*` (all eight)   | **Not overridden** — UTC surfaces, true UTC values preserved                                                                                             |

The zone name `toString` and `toTimeString` print in parentheses is the one the browser itself prints in the spoofed zone, which isn't the instant's own `Intl` name. V8, SpiderMonkey and JavaScriptCore all print the zone's name as it is named today, standard or daylight by whether the instant is in daylight time, and where today's zone has no such name its standard offset (`GMT±hh:mm`). V8 also decides daylight time before 1970 and after 2038 at the same date in an equivalent year between 2008 and 2037. `src/shared/zone-name.ts` follows that, deciding daylight time by the instant's `Intl` name where it is one of this year's two and by the offsets a year either side where it isn't. A zone `Intl` names only by its offset today prints today's offset in every year, and a zone with no daylight time today takes its daylight name from a past summer only while the zone was named then as it is today. The lowest offset a year either side is kept per 30-day span, so naming a date costs one or two `Intl` reads, as for a recent date, and the past summer's name is looked for once per realm. The worker payload embeds the same function by source text.

Every override of these methods answers as the browser does where the answer has no zone in it: with protection off, for a receiver that isn't a Date (the browser's own error, before any argument is read), and for an Invalid Date (`NaN`, `"Invalid Date"`; the setters convert their arguments first, as natively, and `toLocale*` reads none). Everywhere else the answer is spoofed, and nothing in a spoofing step is caught: a failure there, such as running out of stack, reaches the page as the error it is rather than as the browser's own answer. The same holds for `document.lastModified`, `navigator.language` and `navigator.languages`, and in workers.

### Sub-minute historical offsets

Before a zone adopted standard time its offset was local mean time, which has seconds: Asia/Tokyo was +9:18:59 until 1888 and America/Los_Angeles −7:52:58 until 1883. Browsers disagree on what `getTimezoneOffset()` returns for those dates:

| Engine                     | `getTimezoneOffset()`, 1879 Tokyo | Source                                                                                                                                                                                         |
| -------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SpiderMonkey (Firefox)     | −558.98333… (exact)               | `js/src/jsdate.cpp`; measured on Firefox 159                                                                                                                                                   |
| V8, Chrome 156 and later   | −558.98333… (exact)               | [v8/v8@646e0b7](https://github.com/v8/v8/commit/646e0b706cd01876093bdfb2b6708e853ee30e94), fixing [crbug 40814804](https://issues.chromium.org/issues/40814804); first shipped in 156.0.8078.0 |
| V8, Chrome 155 and earlier | −558 (truncated toward zero)      | Same commit                                                                                                                                                                                    |
| JavaScriptCore (Safari)    | −558 (truncated toward zero)      | WebKit `DatePrototype.cpp` (an `int32` minute offset); measured with macOS's system JavaScriptCore (`jsc`), not yet in Safari itself                                                           |

In all of them the local getters (`getHours` … `getSeconds`) keep the seconds, and `toString` / `toTimeString` print whole minutes truncated toward zero (`GMT+0918`). The override has to return what the browser itself returns. Otherwise `getTimezoneOffset` disagrees with every other method for those dates, and arkenfox TZP's `[offsets] timezone` row reads "mixed".

**How the extension decides.** Engine identity can't tell Chrome 155 from 156, so `state.ts` probes behavior once at load (`nativeFractionalOffset`, logic in `src/shared/native-offset-precision.ts`). It runs before any override is installed and, since the injected script runs at `document_start`, before any page script. It reads the native `getTimezoneOffset` and the native local getters at 1800-01-01 12:00 UTC in the real system zone, when every zone was on local mean time. If the getters show seconds, `getTimezoneOffset` either keeps them or drops them, and the override does the same in the top realm and in every same-origin iframe. The probe makes eight native calls on one `Date` and leaves nothing behind.

**When the real zone has no seconds.** The probe can only see the real zone. With ICU 77, 43 of 428 zone ids have no seconds at the probe instant, nor at any January or July from 1800 to 2000: UTC and `Etc/*`, zones whose history starts at offset 0 (Antarctic and Canadian Arctic stations), and whole-minute local mean time zones such as Europe/Warsaw, Asia/Taipei and Africa/Johannesburg. No in-page surface reveals the precision there, so the extension uses what each engine is known to do:

| Build    | Fallback                                                                                                        |
| -------- | --------------------------------------------------------------------------------------------------------------- |
| Firefox  | Keep the seconds                                                                                                |
| Safari   | Truncate                                                                                                        |
| Chromium | `Chrome/N` in the user agent: 156 or later keep the seconds, 155 or earlier truncate, no token keep the seconds |

What the fallback can get wrong: a user agent that claims a different Chrome major than the real one, and the Chromium build running on an engine that isn't V8, both get the user agent's answer.

**Workers** never probe on their own. The content-script path bakes the page realm's decision into the payload as a literal, so blob, data and nested workers agree with the page. The Firefox `filterResponseData` path builds payloads in the background, which runs the same probe once on its own `Date` (same engine and system zone as the page).

### Intl

| API                                                | Override Behavior                                                           |
| -------------------------------------------------- | --------------------------------------------------------------------------- |
| `Intl.DateTimeFormat` constructor                  | Injects spoofed timezone when no explicit tz                                |
| `Intl.DateTimeFormat.prototype.resolvedOptions`    | Returns spoofed tz for non-explicit instances                               |
| `Intl.DateTimeFormat.prototype.formatToParts`      | Inherits spoofed timezone from the constructor; no separate override needed |
| `Intl.DateTimeFormat.prototype.formatRange`        | Inherits spoofed timezone from the constructor (feature-gated)              |
| `Intl.DateTimeFormat.prototype.formatRangeToParts` | Inherits spoofed timezone from the constructor (feature-gated)              |

**How the arguments are read.** `Intl.DateTimeFormat`, `Date.prototype.toLocale*` and `Temporal.Instant.prototype.toLocaleString` read the page's `timeZone` option once (`src/content/injected/intl-arguments.ts`; in workers its twin `__zoned`). The browser gets a new object that inherits from the page's options (after `Object()`, as the browser converts them, so a string, number or function counts as options too) and carries the zone that was read as its own, read-only `timeZone`: the spoofed zone when the page gave none or `undefined`, otherwise the page's value converted to a string once (so `null` is `"null"`, which the browser refuses as it does without the extension). Every other option, inherited ones included, is read by the browser from the page's object, once, as without the extension. A call whose receiver the browser refuses reads none of the page's arguments, as natively: `Date.prototype.toLocale*` on something that isn't a Date or on an Invalid Date (which gives "Invalid Date"), and `Temporal`, `Number` or `BigInt` `toLocaleString` on the wrong type. Nothing is retried: when the browser throws for the page's arguments, the page gets that error (with the extension's frames removed from its stack), as it would without the extension. With no spoofed zone the page's options reach the browser untouched. With a Reported Language set, every call that takes a `locales` argument (`Intl` constructors, `Date`, `Temporal`, `Number`, `BigInt` and `Array` `toLocaleString`, `localeCompare`, `toLocaleUpperCase`, `toLocaleLowerCase`, in pages, frames and workers) reads it once, as the browser's list conversion does: a string, `null` or an `Intl.Locale` (recognised by its internal slot, not by `Symbol.toStringTag`) goes to the browser as it is; anything else has its `length` and each present element read once, element objects converted to a string once, and the browser gets a new array of what was read. An empty list (`[]`, `{ length: 0 }`, a number) asks for the default locale natively and gets the Reported Language; any other list is the page's explicit choice. `Array.prototype.toLocaleString` passes a given list to each element, which reads it itself, as natively. `localeCompare` and the case mappings convert their string arguments before reading the list, in the browser's order. Here too nothing is retried with the page's arguments.

### Constructor subclassing fidelity (`new.target`)

Every constructor the extension replaces (`Date`, `Intl.DateTimeFormat`, the other `Intl` constructors when locale spoofing is on, `Worker`, `SharedWorker` and `RTCPeerConnection`) has to construct like the native one. They route through `Reflect.construct(Original, args, new.target)`, so `class X extends Date {}` or `class X extends Worker {}`, and `Reflect.construct(Date, args, F)`, yield an instance carrying the caller's prototype: `new X() instanceof X` is `true` and `Object.getPrototypeOf(new X()) === X.prototype`, while the spoofing still applies through the subclass. A wrapper that returned `new Original(...)` would discard `new.target`, which breaks the page's subclass and is a deterministic tell (`Worker` and `SharedWorker` did this until [#311](https://github.com/GeoSpoof/geospoof/issues/311)). Constructors that natively throw without `new` (`Worker`, `SharedWorker`, `RTCPeerConnection`, and every `Intl` constructor except `DateTimeFormat`, `NumberFormat` and `Collator`) let the native throw its own `TypeError`. Called without `new`, `DateTimeFormat`, `NumberFormat` and `Collator` call the native as a function with the caller's `this`, so ECMA-402's legacy chaining behaves natively: `Intl.DateTimeFormat.call(Object.create(Intl.DateTimeFormat.prototype))` returns its receiver, which formats in the spoofed zone and locale. `tests/e2e/constructors.spec.ts` compares all of them with the same Chromium running without the extension, in the top window, a same-origin iframe and `blob:`/`data:` workers.

### Temporal (feature-detected)

| API                                                  | Override Behavior                               |
| ---------------------------------------------------- | ----------------------------------------------- |
| `Temporal.Now.timeZoneId`                            | Returns spoofed identifier                      |
| `Temporal.Now.plainDateTimeISO`                      | Passes spoofed tz when no arg                   |
| `Temporal.Now.plainDateISO`                          | Passes spoofed tz when no arg                   |
| `Temporal.Now.plainTimeISO`                          | Passes spoofed tz when no arg                   |
| `Temporal.Now.zonedDateTimeISO`                      | Passes spoofed tz when no arg                   |
| `Temporal.ZonedDateTime.prototype.offsetNanoseconds` | Passthrough getter; kept for `toString` masking |
| `Temporal.ZonedDateTime.prototype.offset`            | Passthrough getter; kept for `toString` masking |

### Worker-scope overrides (`SPOOF_CORE`)

Web / Shared / Service Workers get a fresh global that never passes through the main-world content-script injection, so `Date` / `Intl.DateTimeFormat` / `Temporal.Now` inside a worker would otherwise report the **real** timezone. The extension closes this by prepending a self-contained ES5 spoofing payload (`SPOOF_CORE`, `src/shared/worker-payload.ts`) to worker scripts — via the content-script `Worker` / `SharedWorker` constructor wrapper for blob / data / nested workers on every engine, and via the Firefox `webRequest.filterResponseData` listener for URL-based / module / service workers (see [Known Limitations](#known-limitations) for the engine matrix; geolocation isn't exposed to workers, so this is a timezone-only concern).

A blob, data, or nested worker created before the settings reach the page is started through a relay once they arrive and gets the same payload (Known Limitations #1 lists the early workers that aren't held).

The payload reaches **full parity with the main realm** — every timezone-affecting surface is overridden with identical behavior:

| Surface (in worker scope)                                                               | Override behavior                                                                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Date` constructor + `Date.parse`                                                       | `new.target`-aware (subclassing / `Reflect.construct` preserve the subclass prototype); ambiguous-string and multi-arg construction epoch-adjusted to the spoofed zone; no-`new` `Date()` returns a spoofed-zone string (CreepJS `valid.date` consistency) |
| `Date.prototype.getTimezoneOffset`                                                      | Intl-derived spoofed offset; keeps or drops seconds before standard time per the page's decision ([details](#sub-minute-historical-offsets))                                                                                                               |
| `Date.prototype` local getters (`getHours`…`getFullYear`, `getDay`)                     | Read in the spoofed zone                                                                                                                                                                                                                                   |
| `Date.prototype.getMilliseconds`                                                        | Passthrough (timezone-independent); registered for `toString` masking                                                                                                                                                                                      |
| `Date.prototype` local setters (`setHours`…`setFullYear`)                               | Components interpreted in the spoofed zone, DST-refined; round-trip against the spoofed getters                                                                                                                                                            |
| `Date.prototype.{toString,toDateString,toTimeString,toLocale*}`                         | Formatted in the spoofed zone; `GMT±HHMM` offset in whole minutes truncated toward zero                                                                                                                                                                    |
| `Intl.DateTimeFormat` constructor + `resolvedOptions`                                   | `new.target`-aware; injects the spoofed zone when none is explicit                                                                                                                                                                                         |
| `Temporal.Now.{timeZoneId,plainDateTimeISO,plainDateISO,plainTimeISO,zonedDateTimeISO}` | Spoofed identifier / spoofed zone when no explicit arg (feature-detected)                                                                                                                                                                                  |
| `Function.prototype.toString`                                                           | Masks every override as `[native code]`; derives the engine-specific surround format at runtime, and an accessor's `get `/`set ` form from the native accessor it replaces                                                                                 |

**Native-method shape fidelity.** Every non-constructor override above is installed through a concise-method wrapper (`__nativeMethod`, the worker-payload twin of the main realm's `stripConstruct`), so it has **no own `prototype` and no `[[Construct]]` slot** — matching native methods, where `new Date.prototype.getHours()` and `Reflect.construct(Date.prototype.getHours, [])` throw `TypeError` — and carries the correct native `name` / `length` / `[native code]` toString. The two real constructors (`Date`, `Intl.DateTimeFormat`) keep their own `prototype` and `[[Construct]]`. Without this, a naive `function(){}` override would carry a `prototype` and be constructable, a worker-side tell distinct from the timezone value.

**Frames with their own copy.** A same-origin frame loaded from a URL runs its own copy of the injected script, which can install its overrides before the parent's copy reaches the frame. The parent's `Function.prototype.toString` prints those as the browser's own functions too (`tests/e2e/frame-masking.spec.ts`).

Not applicable in worker scope (correctly absent): geolocation, permissions, `document.lastModified`, WebRTC, XSLT, iframe / DOM cascade — those APIs don't exist there.

### Document overrides

| API                                        | Override Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Document.prototype.lastModified` (getter) | Reformats the native `"MM/DD/YYYY HH:MM:SS"` string from the real system timezone into the spoofed timezone. Covers `document.lastModified`, `DOMParser`-constructed documents, and `iframe.contentDocument.lastModified` via prototype-level patching. On Chromium, Chrome formats the string in the OS zone even while the engine's zone is emulated (Engine-level Spoofing, or an override Chrome kept after its session ended), so every realm compares the OS offset it recovers from a blank document's `lastModified` ("now" in the OS zone) with the engine's own and, where they differ, parses with the OS offset, whatever the payload says; the page never sees the OS zone. With nothing spoofed (protection off, a Filters exclusion) on a page whose override Chrome kept, it prints the engine's zone, as native `Date` does. A `Last-Modified` header from the other side of an OS DST change then comes back off by the DST delta |

### Function masking and stealth infrastructure

| API                           | Override Behavior                                |
| ----------------------------- | ------------------------------------------------ |
| `Function.prototype.toString` | Returns `[native code]` for registered overrides |

### Iframe patching

Two accessor properties on `HTMLIFrameElement.prototype` are wrapped at the top level. When a same-origin iframe window is first accessed, `patchIframeWindow` runs synchronously and installs overrides on the iframe's realm:

1. `Function.prototype.toString` — native-`[native code]`-reporting mask
2. Geolocation — `getCurrentPosition` / `watchPosition` / `clearWatch` on the iframe's `Geolocation.prototype`
3. Permissions — `query` on the iframe's `Permissions.prototype`, returning a prototype-linked `PermissionStatus` with `state: "granted"` for geolocation
4. Intl — `Intl.DateTimeFormat` constructor + `resolvedOptions` on the iframe's realm
5. Date — full spoofing-aware `Date` constructor + `Date.parse` on the iframe's realm
6. Temporal — `Temporal.Now.{timeZoneId,plainDateTimeISO,plainDateISO,plainTimeISO,zonedDateTimeISO}` when available
7. Document — `Document.prototype.lastModified` getter override on the iframe's realm
8. Nested-iframe cascade — iframe-realm copies of `HTMLIFrameElement.prototype.{contentWindow,contentDocument}` getters, `Node.prototype.{appendChild,insertBefore,replaceChild}`, `Element.prototype.{append,prepend,replaceWith,insertAdjacentElement,insertAdjacentHTML}`, the `innerHTML` setter, plus a `MutationObserver` on the iframe's own `documentElement`. This causes nested iframes to trigger `patchIframeWindow` recursively to any depth.

Since `match_origin_as_fallback` (see [Opaque frames and early seeds](#opaque-frames-and-early-seeds)), the browser also runs the content scripts inside same-origin `about:blank` and `about:srcdoc` frames, and in Chromium and Firefox those scripts install the overrides in every document they run in, before any of the page's code can reach the realm, including code that runs inside the insertion that created the frame. The parent still patches a frame's realm the first time it reaches it, once per document (`src/content/injected/realm-guard.ts`): a document that replaces another in the same frame or window is patched again, also where the browser keeps the frame's window for it (a frame's first same-origin document after its initial `about:blank`), whose own scripts install over the parent's earlier patch. The patch is single over whatever the realm holds, the frame's own layer included (see above). The top window's script also patches a realm again when it reaches one that another GeoSpoof layer patched over its patch (on Safari, also after the `write`, `writeln`, `execCommand` or `close` call that gave a document a new root element). A realm is patched again at most once per document and root element, frames' own layers never patch over another layer, and a `Date` the page put in a frame, a `Proxy` or a subclass included, stays the page's.

The patch computes local time from GeoSpoof's own view, whatever the frame holds. The frame's `Date` constructor and `Date.parse` parse strings with the `Date` captured when the injected script loaded, take the adjustment from the injected script's own state, and hand the frame's `Date` only the resulting number; `lastModified` parses the string returned by the top window's native getter, recorded when the injected script loaded, called on the frame's document. The frame's own builtins only convert the page's arguments, so their errors are the frame's. So the patch is single over a frame whose own scripts already installed GeoSpoof's overrides, settled or not, and over a frame whose `Date`, `Intl.DateTimeFormat`, `getTimezoneOffset`, `Intl` or `lastModified` getter the page replaced first. In a frame whose `lastModified` getter the page replaced first, reading GeoSpoof's getter on something that isn't a document also calls the getter the frame held, to raise the frame's own error; what it returns is dropped.
An insertion can't see into the shadow trees under the node it inserts, so it can't find a frame there that it gives a window: one whose host wasn't in the page yet, or one whose host left the page, losing the frame's window, and was put back. So every frame seen in a shadow tree is kept, weakly, for as long as the page holds it, and a microtask after each insertion its window is patched if it is a new one. A host copied with `cloneNode`, `importNode` or `Range.cloneContents` can take a copy of its shadow root along, frames included, that no insertion sees into either; those wrappers scan the copy's open shadow roots, so its frames are kept the same way. They do it once `attachShadow` or a wrapped HTML parser has made a shadow root that is copied with its host (`clonable`); until then copies aren't walked, and cost what they cost without the extension. A frame whose window hasn't changed costs that check a few native reads (about 0.1 µs per frame in Chromium), and a page holding many frames whose hosts aren't in the page doesn't slow its other insertions.

Frames in shadow roots the injected script can't open, such as closed roots, roots the parser declared and copies of clonable roots, are found by the content script, which opens shadow roots with the extension's own lookup (`src/content/shadow-frames.ts`). It watches each document GeoSpoof patches, looks up the elements added to it and to each root it finds, and hands every frame it finds in a root to the injected script, which patches it as above. While a document loads, the watch also looks again at what each change to it, each script's `load` or `error` and each `document.write`, `open` and `close` name. What the watch remembers is keyed weakly by what it is about, so it keeps nothing alive that the page has let go.
In Firefox, when a frame, `<object>` or `<embed>` loads, the parent patches each of its same-origin child frames (`installFrameLoadPatching`), listening on its document first from `document_start`; each document is still patched once. This covers the document Firefox shows in a frame whose XSLT transform failed.
Cross-origin iframes throw `SecurityError` on any access and are silently skipped. All shape/descriptor checks in the cascade use tag-name / duck-typing rather than `instanceof`, because elements created in the iframe's realm are not instances of the top-level constructors.

| API                                                    | Override Behavior                       |
| ------------------------------------------------------ | --------------------------------------- |
| `HTMLIFrameElement.prototype.contentWindow` (getter)   | Patches iframe on access                |
| `HTMLIFrameElement.prototype.contentDocument` (getter) | Triggers `contentWindow` patching first |

### DOM insertion wrapping

Wrapped to synchronously scan inserted subtrees for iframes and patch them before the next line of JavaScript executes. A `MutationObserver` on `document.documentElement` catches anything missed by the wrappers.

| API                                                                                          | Override Behavior                                                      |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `Node.prototype.appendChild`                                                                 | Calls original, then scans inserted node                               |
| `Node.prototype.insertBefore`                                                                | Calls original, then scans inserted node                               |
| `Node.prototype.replaceChild`                                                                | Calls original, then scans inserted node                               |
| `Element.prototype.append`                                                                   | Calls original, then scans inserted nodes                              |
| `Element.prototype.prepend`                                                                  | Calls original, then scans inserted nodes                              |
| `Element.prototype.replaceWith`                                                              | Calls original, then scans inserted nodes                              |
| `Element.prototype.insertAdjacentElement`                                                    | Calls original, then scans inserted element                            |
| `Element.prototype.insertAdjacentHTML`                                                       | Calls original, then scans parent subtree                              |
| `Element.prototype.innerHTML` (setter)                                                       | Calls original setter, then scans target subtree                       |
| `Document.prototype.write`, `writeln`                                                        | Calls original, then scans the document if its window's frames changed |
| `Document.prototype.execCommand`                                                             | Calls original, then scans the document if its window's frames changed |
| `Node.prototype.cloneNode`, `Document.prototype.importNode`, `Range.prototype.cloneContents` | Calls original, then scans the copy's open shadow roots (see above)    |

`write`, `writeln` and `execCommand` compare the document's window's frame count and its last frame before and after the call, read with the native `length` getter. Every engine lists a window's frames in the order they were made, so a frame the call made, a frame it replaced or one the parser moved, changes one of the two. Scanning the whole document on every call made a page that writes one table row per `document.write` take quadratic time (20,000 writes: 2.2 s against 17 ms without the extension in Chromium); they now cost about twice what they cost without it. `execCommand` is judged by that effect, whatever command it was given. Frames in shadow trees aren't in a window's frame list, so the frames kept there are looked at again after every call, as after any other insertion.

## Opaque frames and early seeds

Issue #295. Safari reads `match_origin_as_fallback` from 18.4, in the manifest and in the seed registrations; Safari 18.0 to 18.3 ignore the key, as WebKit ignores keys it doesn't know (read from WebKit's source; not run on those versions), and keep the parent's patch.

**Content scripts in opaque frames.** Every `content_scripts` entry sets `match_origin_as_fallback: true` (`src/build/manifest.ts`), so both scripts run in `data:`, sandboxed `srcdoc` and `data:`, `<object>` and `<embed>` `data:`, and `blob:` frames. The browser matches such a frame by the origin that created it. Before this no GeoSpoof code ran there, and those frames reported the real zone. On Safari the key is also what runs them in a same-origin `srcdoc` frame, which WebKit gives a new window: before it, every `srcdoc` frame's own scripts read the real zone there.

**Early seeds.** The settings reach a page asynchronously, so a page's first `<script>`, and every script in a short-lived `data:` frame (TZP's `isDataURI.timeZone`), used to read the real zone. The background now registers content scripts with `scripting.registerContentScripts` (`runAt: "document_start"`, `allFrames`, `matchOriginAsFallback`, persisted across sessions), in the content script's isolated world (`world: "ISOLATED"`). Their files are static, one value each, written by the build from a committed catalog (`src/shared/seed/catalog.ts` and `catalog-data.ts`, regenerated with `node scripts/generate-seed-catalog.mjs`):

- `seed/scope-any.js` or `seed/scope-top.js`, always first;
- `seed/tz/<zone>.js` for the 597 zones the lookup can return (geo-tz's list, every tzdata zone and alias including `Etc/GMT±N`, and Node's `Intl.supportedValuesOf`; `+` is written `~`);
- `seed/locale/<tag>.js` for the 254 Reported Language tags of Match mode and the popup's suggestions, with their `navigator.languages`;
- `seed/webrtc.js` when WebRTC Protection is on.

Each file dispatches one `CustomEvent` on `window`, on a name random per document that the content script keeps on its isolated-world global for them (see [Content Script → Injected Script Communication](#content-script--injected-script-communication)). The browser runs the files synchronously at `document_start`, before any page script, and `injected.js` listens until the page's first script. Firefox and Chromium run them after both manifest scripts. WebKit runs them between `content.js` and `injected.js`, before anything listens, so each file also keeps its message on the isolated-world global; once `injected.js` has installed its overrides it asks the content script to send the queued messages again (`requestQueuedSeeds`, `src/shared/seed/event.ts`). They make no network request, so page CSP, `Permissions-Policy` and resource timing don't see them, and nothing is left on `window`. `injected.js` applies a seed only before the real settings arrive, each kind once, and the settings event still overwrites it. A seed never carries a location, so geolocation and `permissions.query` keep waiting for the settings and "keep the location prompt" isn't bypassed. A zone the engine already reports (Engine-level Spoofing) is left to the engine. The files add about 80 KB to the package (about 230 KB zipped, mostly per-file overhead).

The files are written under `content/seed/`, because the GeoSpoof app bundles `dist/` folder by folder and `content/` is one of its folders.

**Safari.** The same files and plan, registered when the background starts and on every save. WebKit reports `world` in lower case, and before 18.4 registers the seeds without `matchOriginAsFallback` and leaves it out of what it reports, which counts as the same registration. From 18.4 the seeds run in `srcdoc` and opaque frames, as the manifest's scripts do: measured in WebKit (`WKWebExtension` harness, macOS 27), a `srcdoc` frame's first script, placed by `appendChild` or `innerHTML` in the page or in an open or closed shadow root while the page's first script ran, read the real zone in all six cases without the key, still in five or six of six with only the manifest's key (those frames start before the page's own settings arrive, so there is nothing to adopt), and the spoofed zone in all six with the seeds' key as well, on each of two loads. Reported Language lists the tag alone, as WebKit does. Settings changed in the app reach the seeds only when the background next adopts them, so the first page loaded after a change can give its first script the previous value (the old zone after turning protection off, or after moving), and later scripts and pages the new one. Measured in WebKit on macOS 27.0.1 (`WKWebExtension` harness): without seeds the first script read the real zone on 5 of 5 loads; with them it read the spoofed zone and matched Reported Language on every load, per-site locations included, and a page excluded by Filters read the real zone throughout.

**Where seeds apply.** The registrations follow the plan of the Firefox bootstrap (`planBootstrapScripts`, Known Limitations #10) and its rule: _a seed may be absent but never wrong_.

| Settings                                                                                                       | Seeded                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Protection on, Filters on every site, no per-site location                                                     | every http(s) page and frame (`scope-any`), including opaque and cross-origin frames                                                                                                                                                                           |
| Filters in Allowlist or Denylist mode, or per-site locations                                                   | top frames, and opaque frames (`data:`, `about:`, `blob:`) whose `location.ancestorOrigins` are all the top page's origin (`scope-top`); in Firefox before 148, which has no `ancestorOrigins`, `about:` and `blob:` frames whose own origin is the top page's |
| A plan item that needs site-group or link-list patterns (Chromium, or past 500,000 on Firefox)                 | nothing for that item                                                                                                                                                                                                                                          |
| A zone, or a Reported Language tag, outside the catalog                                                        | nothing for that item                                                                                                                                                                                                                                          |
| Protection off                                                                                                 | no registration                                                                                                                                                                                                                                                |
| A top-level window on `data:`, or on `about:` or `blob:` with an opaque origin                                 | nothing in it, or in frames that can read its location (`seedScopeApplies`): the background judges such a window by its own URL and turns GeoSpoof off there, so a seed would switch its zone back to the real one                                             |
| A top-level `about:` window with a site's origin (a pop-up from `window.open()`, or one sent to `about:blank`) | follows the scope, like a site's `blob:` page: the background judges such a window by the origin that made it, which its content script reports (`pageUrlForScope`)                                                                                            |

The seeds are removed before a settings write that changes which pages they run on, and before every site-group data write that changes a referenced token, then registered again; a write that changes only the files swaps them in place (the write window in #10). At background start the registered seeds are compared with the plan and left alone when they match, so a Chromium service worker restart opens no gap. Their ids carry the extension version, so an update registers them again. Chrome before 119 rejects `matchOriginAsFallback` in `registerContentScripts`; the seeds then register without it and opaque frames go unseeded (unit-tested against that error, not run on an old Chrome).

**Workers in page-authored opaque documents.** Worker patching is installed in a `data:` or `about:srcdoc` document that is cross-origin only because it's opaque, when none of its ancestors has an origin other than the top page's. Third-party http frames, and opaque frames they create, keep the skip described in #4.

**Measured** with Tokyo spoofed from Los Angeles, in Firefox 162 (WebDriver BiDi, temporary install) and Chromium 160 (Playwright), 2–3 loads per kind. With default settings the first script, a read 1 s later and a `blob:` worker all reported `Asia/Tokyo` in `data:` frames (set by property, attribute, `innerHTML`, after `javascript:false`), sandboxed `srcdoc` and `data:` frames, nested `data:` frames, `<object>` and `<embed>` `data:` frames, and `blob:` and `srcdoc` frames. Cross-origin and sandboxed cross-origin http frames read `Asia/Tokyo` first and later, and their workers the real zone (#4). Top frames read the spoofed zone and the matched Reported Language in their first script. TZP's `isDataURI.timeZone` read `Asia/Tokyo` on load and in 5 reruns on both engines, with default settings and with a per-site location for another site. With a per-site location (Paris on `localhost`, Tokyo elsewhere), each page's top frame and direct `data:` frames read their own site's zone first, and a `data:` frame inside the other site's frame wasn't seeded.

## Engine-level Spoofing (Chromium)

An optional, off-by-default Chromium mode (`Settings.debuggerModeEnabled`,
implemented in `src/background/debugger-spoof.ts`) that also sets the **timezone**
in the browser engine through the Chrome DevTools Protocol, keeping the
page-world injection as the fallback wherever that doesn't reach.
It exists to narrow two gaps the content-script path cannot cover on Chromium
MV3 (which has no `webRequest.filterResponseData`):

- **Workers** — `Emulation.setTimezoneOverride` sets the zone in the tab's
  renderer process: the page, its same-process iframes, and the workers running
  there, including module workers, so URL-based workers that run unpatched
  under the injection path on Chromium are covered. A cross-origin iframe runs
  in its own process. On Chrome 125+ it's attached as a child session that
  gets the page's zone as soon as it attaches, so the workers it starts get
  the zone, including ones its first script starts, and so do its later reads.
  Its own first `<head>` script can still run before that and read the real
  zone (Known Limitation 4). A frame no session reaches falls back to the
  injected timezone (the "Timezone injection" row below).
- **Cold-start race** — narrowed, not closed. In a tab GeoSpoof already holds,
  a page whose zone is the same as the previous page's runs its first script
  with it. A tab's first page runs its first scripts with the real zone (Known
  Limitation 3), and a page whose zone differs from the previous page's runs
  them with the previous page's zone (Known Limitation 15).

| Aspect             | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trigger            | Opt-in only (`debuggerModeEnabled`); no-op when off, on non-Chromium builds, or when `chrome.debugger` is unavailable                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Mechanism          | `chrome.debugger.attach` per in-scope http/https tab, then `Emulation.setTimezoneOverride` with the spoofed IANA id. On Chrome 125+, `Target.setAutoAttach` (flat sessions) attaches each cross-origin iframe, and through it its own cross-origin iframes, as a child session (`src/background/debugger-sessions.ts`), and the zone the tab's root was set to is sent to it as soon as it attaches; each step is bounded to 1 s. New frames aren't paused for it (`waitForDebuggerOnStart: false`): with pausing, Chrome 156 also paused the page's new dedicated workers, and on a page where another extension's frame made Chrome end the session nothing resumed them (every dedicated worker hung in about one load in five)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Early attach       | `webNavigation.onBeforeNavigate` (runtime `webNavigation` permission); falls back to `tabs.onUpdated` when that permission isn't granted. With the permission, the zone is applied again on `onCommitted` (the URL that committed, after any redirects) and `onErrorOccurred` (the page that stays after a download, a 204 or a failed navigation). A tab GeoSpoof already holds isn't attached again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Scope              | Honors the same per-site all/allowlist/denylist scope as the injection path; out-of-scope or denylisted tabs are detached                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Geolocation        | **Not** handled here — CDP geolocation override races the first `getCurrentPosition` grant, so geolocation stays on the prompt-free injected path                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Timezone injection | The payload still carries each page's zone, flagged `engineTimezone`. Each frame compares it with the zone its own engine reports (`engineReportsZone`): where they match, `Date`/`Intl`/`Temporal` stay native and report the zone from the engine; where they don't (a frame no session reaches, a tab Chrome won't attach to, a session that was cancelled or ended, an override that hasn't landed yet), and on a delivery marked `engineTimezoneSettled: false` (see State), the injected overrides take the zone. The CDP zone (`buildOverridesForTab`) and the payload zone (`buildPagePayload`) come from the same resolver over the same top-level URL, so a frame reports its top-level page's zone either way. The page world gets only the flag, never the real zone. A page Chrome is prerendering gets `engineTimezone: false` and the injected path until it's shown, because the tab's session doesn't reach it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Not covered        | Where a frame falls back to the injected overrides, it has their coverage, not the engine's: its first scripts run before its settings arrive (#3), and the URL workers it starts keep the real zone (#1). A cross-origin iframe's first `<head>` script can run before its child session sets the zone and read the real zone (Known Limitation 4 has the numbers); the workers that script starts got the zone in every load measured. Chrome ends the tab's session when another extension's frame (`chrome-extension://`, as password managers add) appears in the page, and won't attach while the page shows one; GeoSpoof attaches again on the next navigation, so on such a page the engine override usually holds, but sometimes the page uses the injected path (its URL worker had the spoofed zone in 22 of 24 loads with `webNavigation`, 24 of 24 without). Cross-origin iframes before Chrome 125 use the injected path too. Chrome can also run two tabs' cross-origin iframes in one process; the override is per process and the first one set wins, so the second tab's iframe starts its workers in the other tab's zone, while its `Date`/`Intl` report its own page's zone through the injected fallback. `document.lastModified` follows the page's zone (see [Document overrides](#document-overrides)), except that a `Last-Modified` header from the other side of an OS DST change is off by the DST delta (an hour for most zones). Measured in Chrome 156                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Teardown           | Reverts explicitly (`setTimezoneOverride` with empty id) on the child sessions and the root, then detaches. When a session ends with its tab still open (the user cancelled the bar, or another extension's frame appeared in the page and Chrome ended it), the tab is sent its settings again, so each frame re-checks whether its engine still reports the page's zone. If the user cancelled the bar, a reconcile of the tab still in flight stops too, so it can't attach again and bring the bar back (the tab's next navigation does attach). After a `target_closed`, a navigation in flight may attach again on its new document, which is how a page with another extension's frame gets its zone. On a page showing another extension's frame, Chrome keeps the override after ending the session and refuses both the revert and a new attach while the frame is shown ("Cannot access a chrome-extension:// URL of different extension"). So turning protection off or excluding the site reaches that page only at its next navigation or reload; until then the page and the workers it starts keep the spoofed zone. After turning the mode off, only those workers keep the engine zone; the page's `Date`/`Intl` report the same zone through the injected path, as they should. In each case `document.lastModified`, DOMParser documents and iframe documents report the zone the frame's `Date` reports: every Chromium realm checks the engine's offset against the OS offset itself rather than trusting the payload's `engineTimezone`. Measured in Chrome 156 on both attach paths; on a page without such a frame every change took effect at once                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Permission         | `debugger` is declared **required** (Chrome forbids it in `optional_permissions`) but maps to the existing "access your data on all websites" warning, so it adds no new install prompt. Chrome shows a "GeoSpoof started debugging this browser" bar only while the mode is actually attached                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| State              | In memory: which tabs GeoSpoof holds, the zone each was set to, their child sessions, a number for each tab's newest reconcile, and the newest settings revision delivered to each tab's page (`TabSessionTracker`). A navigation (start, commit, abort, same-document), a settings change and a teardown each start a reconcile when their event arrives (a settings change before it lists the tabs, so a tab that navigates meanwhile keeps the navigation's zone); an older one sends nothing once a newer one has started, so the newest is the last to write whichever settings read or tab list finishes first. A settings change's reconcile reads the stored settings after it starts rather than using its handler's snapshot: handlers reach it after their broadcast, badge or injection work, so an older change's handler that gets there after a newer one's applies the newer settings again, never its own. A reconcile whose settings read fails sends nothing, so a storage error never reverts or detaches a session the way the default settings (spoofing off) would; the next settings change or navigation reconciles the tab. Each page delivery (a push, or a content script's `GET_SETTINGS` reply) also records, for its tab, the settings revision it was built from (see [Settings revision](#settings-revision)). From then on a reconcile that read older settings sends that tab nothing that would set a different zone, and the delivery first waits, at most 1 s, for such commands already in flight to the tab. If one is still in flight at 1 s, it can land after the delivery, so the delivery goes out with `engineTimezoneSettled: false`: every frame takes the injected overrides for that delivery, whatever its engine reports, and stays in Engine-level mode, so the workers it starts keep re-checking the engine's zone. A frame keeps native `Date`/`Intl` only after a delivery during which no such command could still land, so the engine isn't moved back to the older zone under it, even when the newer change's own reconcile is still waiting on another tab's broadcast. The tab's engine, and the workers that follow it, can still report the older zone until that reconcile runs, as after any settings change. A newer save that leaves the tab's zone alone (a logging toggle) doesn't stop an older change from reaching the engine. A child session gets the zone the newest reconcile set on the root as soon as it attaches, with no lookup (unless the page was delivered newer settings with another zone), and that reconcile's own pass over the children overwrites it in order. An attached session keeps the service worker alive (Chrome 118+); after a forced restart, a held tab's child sessions are rediscovered by turning auto-attach off and on. `chrome.debugger.getTargets()` stays the source of truth for which tabs are attached; settings are read fresh per event |

## Stealth Properties Verified by Test Suite

The test suite on the verification site validates that every override is indistinguishable from native. For each overridden function, the following eight properties are checked:

1. **toString masking** — `Function.prototype.toString.call(fn)` contains `[native code]`
2. **name** — `fn.name` equals the property name
3. **length** — `fn.length` matches native arity (validated against a clean iframe reference)
4. **no own prototype** — non-constructors have no own `prototype` property; constructors do
5. **non-constructable** — non-constructors throw `TypeError` on `Reflect.construct`; constructors succeed
6. **descriptor flags** — `Object.getOwnPropertyDescriptor` flags match native (validated against a clean iframe reference)
7. **strict-mode .caller** — accessing `.caller` throws `TypeError`
8. **strict-mode .arguments** — accessing `.arguments` throws `TypeError`

For accessor properties (`contentWindow`, `contentDocument`, `innerHTML`), a separate battery validates:

- Accessor descriptor shape (get/set presence, configurable, enumerable)
- No data descriptor where native has an accessor
- Getter/setter function stealth (toString, name, length)

### Real-browser comparison (Chromium)

This repo's own real-browser suite (`tests/e2e`, run with `npm run test:e2e`; see [MAINTENANCE.md](MAINTENANCE.md#real-browser-tests)) loads the built extension in Playwright's Chromium and compares each override's shape (toString from its own and the parent realm, `name`, `length`, own keys and their descriptors, [[Prototype]], constructability, wrong-receiver errors, brand checks) with the same Chromium build running without the extension, in the top window, a same-origin iframe, a cross-origin iframe, and `blob:`/`data:` workers. When it was added (December 2026, Chromium 159) it found eight differences the checks above don't cover, F1–F8, all fixed since and asserted equal to native now:

- **F1** `Date.prototype` was writable, and the `Date` statics were in a different own-key order (`parse` after `UTC`), in windows and in inline workers.
- **F2** `Intl.DateTimeFormat.supportedLocalesOf` was enumerable, and `Intl.DateTimeFormat.prototype.constructor` still pointed at the native constructor.
- **F3** the `RTCPeerConnection` wrapper was a `class … extends` subclass: no native statics (`generateCertificate`, the diagnostic-logging methods), a `prototype` of its own holding only `constructor`, and the native class as its [[Prototype]].
- **F4** `RTCPeerConnection.prototype.getStats` was an `async function`, so its [[Prototype]] was `AsyncFunction.prototype`.
- **F5** the `Worker` and `SharedWorker` wrappers inherited from `Function.prototype` instead of `EventTarget`.
- **F6** the top-realm `HTMLIFrameElement.prototype.contentWindow` / `contentDocument` getters were named without the `get ` prefix, in `name` and in their V8 toString.
- **F7** every override installed in a same-origin iframe inherited the top realm's `Function.prototype`, so `Object.getPrototypeOf(f)` and `f.toString` weren't the iframe's.
- **F8** a same-origin iframe's own `Worker` wasn't wrapped, so an inline worker started through it reported the real zone.

The constructor fixes share `mirrorConstructorShape` (`function-masking.ts`), which gives an override the native's `prototype` descriptor, statics in native order, [[Prototype]] and `prototype.constructor`; the iframe patcher moves what it installs onto the iframe's `Function.prototype` (`adoptOverridesInto`). The same pass fixed three neighbours of these: the `innerHTML` setter's name (`set innerHTML`), the `webkitRTCPeerConnection` alias (natively the same function as `RTCPeerConnection`; it was left native, so `new webkitRTCPeerConnection()` also skipped WebRTC protection), and the `supportedLocalesOf` and `prototype.constructor` shape of the other `Intl` constructors that locale spoofing wraps. The suite compares one Chromium build; the same shapes weren't compared in Firefox or Safari. One Firefox difference is known: SpiderMonkey lists a native constructor's statics before `prototype`, `length` and `name` (native `Date` is `UTC, parse, now, prototype, length, name`), while an override keeps V8's order, `length, name, prototype` first. A new difference goes in `tests/e2e/findings.ts` with its probe keys, and the suite fails when one is fixed until its entry is removed.

### Additional Shape Fidelity Checks (Geolocation)

| Check                                                                       | What it validates                                              |
| --------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `Object.prototype.toString.call(navigator.geolocation)`                     | Returns `[object Geolocation]` (Symbol.toStringTag brand)      |
| `Object.prototype.toString.call(position)`                                  | Returns `[object GeolocationPosition]`                         |
| `Object.prototype.toString.call(position.coords)`                           | Returns `[object GeolocationCoordinates]`                      |
| `Object.prototype.toString.call(navigator.permissions)`                     | Returns `[object Permissions]`                                 |
| `Object.prototype.toString.call(permissionStatus)`                          | Returns `[object PermissionStatus]`                            |
| `Object.keys(position)`                                                     | Returns `[]` (no own enumerable keys)                          |
| `Object.keys(position.coords)`                                              | Returns `[]` (no own enumerable keys)                          |
| `Object.getOwnPropertyNames(position)`                                      | Returns `[]` (no own string keys at all)                       |
| `Object.getOwnPropertyNames(position.coords)`                               | Returns `[]` (no own string keys at all)                       |
| `Object.getOwnPropertySymbols(position)`                                    | Returns `[]` (no own symbol keys)                              |
| `Object.getOwnPropertySymbols(position.coords)`                             | Returns `[]` (no own symbol keys)                              |
| `Object.getOwnPropertyDescriptor(coords, "latitude")`                       | Returns `undefined` (inherited from prototype)                 |
| `JSON.stringify(position)`                                                  | Produces native-shaped output with coords + timestamp          |
| `Geolocation.prototype.getCurrentPosition.call({}, noop)`                   | Throws `TypeError` (brand check)                               |
| `GeolocationPositionError.{PERMISSION_DENIED,POSITION_UNAVAILABLE,TIMEOUT}` | Constants are 1, 2, 3                                          |
| `position.coords.latitude` decimal precision                                | ≥6 decimal places (realistic GPS precision via jitter padding) |

### Internal Consistency Checks

These tests cross-check independent APIs against each other to detect partial spoofing:

| Cross-check                       | APIs compared                                                                                                                                                                                                                                                         |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Offset agreement                  | `Date.getTimezoneOffset()` vs `Intl.DateTimeFormat` shortOffset                                                                                                                                                                                                       |
| Hour agreement                    | `Date.getHours()` vs `toLocaleTimeString("en-US", { hour12: false })`                                                                                                                                                                                                 |
| Minute agreement                  | `Date.getMinutes()` vs `toLocaleTimeString("en-US", { minute: "2-digit" })`                                                                                                                                                                                           |
| Second agreement                  | `Date.getSeconds()` vs `toLocaleTimeString("en-US", { second: "2-digit" })`                                                                                                                                                                                           |
| Day-of-week agreement             | `Date.getDay()` vs `toLocaleDateString("en-US", { weekday: "long" })`                                                                                                                                                                                                 |
| Month agreement                   | `Date.getMonth()` vs `toLocaleDateString("en-US", { month: "long" })`                                                                                                                                                                                                 |
| Date agreement                    | `Date.getDate()` vs `toLocaleDateString("en-US", { day: "numeric" })`                                                                                                                                                                                                 |
| Year agreement                    | `Date.getFullYear()` vs `toLocaleDateString("en-US", { year: "numeric" })`                                                                                                                                                                                            |
| toString offset vs longOffset     | `Date.toString()` GMT±HHMM vs `toLocaleString(undefined, { timeZoneName: "longOffset" })`                                                                                                                                                                             |
| toTimeString vs getTimezoneOffset | `Date.toTimeString()` GMT offset vs `-getTimezoneOffset()`                                                                                                                                                                                                            |
| toDateString vs Intl              | `Date.toDateString()` weekday/month vs `Intl.DateTimeFormat` short weekday/month                                                                                                                                                                                      |
| Temporal vs Intl                  | `Temporal.Now.zonedDateTimeISO().timeZoneId` vs `Intl.DateTimeFormat().resolvedOptions().timeZone`                                                                                                                                                                    |
| format vs formatToParts           | `Intl.DateTimeFormat.format()` vs concatenation of `formatToParts()` values                                                                                                                                                                                           |
| toLocaleString vs Intl.format     | `Date.toLocaleString("en-US", opts)` vs `new Intl.DateTimeFormat("en-US", opts).format()`                                                                                                                                                                             |
| Offset stability                  | Two `Date` instances from the same ISO string have identical `getTimezoneOffset()`                                                                                                                                                                                    |
| Clock monotonicity                | Two consecutive `Date.now()` calls are monotonically non-decreasing                                                                                                                                                                                                   |
| DST across seasons                | Jan vs Jul `getTimezoneOffset()` differ for DST-observing zones                                                                                                                                                                                                       |
| Cross-method offset (6 surfaces)  | `getTimezoneOffset`, epoch arithmetic, `Date.parse`, Intl shortOffset, component arithmetic (`getUTC*` vs `get*`), `Temporal.Instant.toZonedDateTimeISO().offsetNanoseconds` — all must agree for the same instant across 4 historical years (2025, 1976, 1952, 1879) |

### Iframe Behavioral Tests

Validates that geolocation spoofing works across all iframe injection paths:

| Injection path                       | What's tested                                                      |
| ------------------------------------ | ------------------------------------------------------------------ |
| `contentWindow` getter               | Static access after iframe is in the tree                          |
| `Node.prototype.appendChild`         | DOM insertion wrapper scans subtree                                |
| `Element.prototype.innerHTML` setter | String-based injection path                                        |
| `srcdoc` attribute                   | Synchronous document load from attribute (Safari: from 18.4)       |
| `document.write("<iframe>")`         | Parser-based injection (nested iframe via outer iframe's document) |

Each test creates an `about:blank` same-origin iframe, calls `getCurrentPosition` inside it, and asserts the returned coordinates match the top-level identity.

### Iframe Realm Timezone Tests

Validates that timezone spoofing is installed in iframe realms:

| Surface                                                                 | What's tested                                             |
| ----------------------------------------------------------------------- | --------------------------------------------------------- |
| `iframe.contentWindow.Intl.DateTimeFormat().resolvedOptions().timeZone` | Must match top-level Intl resolved zone                   |
| `new iframe.contentWindow.Date("2024-01-01T12:00:00").getTime()`        | Ambiguous string must parse identically to top-level Date |
| `iframe.contentWindow.Temporal.Now.timeZoneId()`                        | Must match top-level Intl resolved zone (feature-gated)   |

### Indirection Bypass Tests (webbrowsertools-style)

| Technique                                        | What's tested                                                                                                   |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `eval("navigator.geolocation")`                  | Dynamic resolution still hits spoofed coords                                                                    |
| `new Function("return navigator.geolocation")()` | Function constructor indirection still hits spoofed coords                                                      |
| `sandbox="allow-same-origin"` iframe             | Sandboxed iframe's `navigator.geolocation` still returns spoofed coords                                         |
| Instance descriptor parity                       | `Object.getOwnPropertyDescriptor(navigator.geolocation, "getCurrentPosition")` matches pristine iframe baseline |
| Prototype toString                               | `Geolocation.prototype.getCurrentPosition.toString()` contains `[native code]`                                  |

### WebRTC Leak Tests

| Surface                         | What's tested                                                                |
| ------------------------------- | ---------------------------------------------------------------------------- |
| Public IP via srflx candidate   | ICE gathering with STUN server must not reveal a public IP in SDP candidates |
| Host candidate mDNS obfuscation | Host-type candidates must use `.local` mDNS hostnames, not raw LAN IPs       |
| Iframe-realm bypass             | `iframe.contentWindow.RTCPeerConnection` gather must not reveal a public IP  |
| `RTCPeerConnection.getStats()`  | Stats reports must not expose local candidate IP addresses                   |

### IP Geolocation Cross-checks

| Check              | What's tested                                                                                                                    |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| Country match      | Public IP country (via geojs.io / freeipapi) must match the country of the spoofed coordinates (via Nominatim reverse geocoding) |
| Regional proximity | Public IP location must be within 500km of the spoofed coordinates (Haversine distance)                                          |

### document.lastModified Tests

| Surface                                                         | What's tested                                                         |
| --------------------------------------------------------------- | --------------------------------------------------------------------- |
| `document.lastModified`                                         | Top-level document's lastModified offset matches the spoofed timezone |
| `new DOMParser().parseFromString("", "text/html").lastModified` | DOMParser-constructed document's lastModified offset matches          |
| `iframe.contentDocument.lastModified`                           | Iframe realm's lastModified offset matches                            |

### Worker Timezone Tests

Validates timezone spoofing across every Worker construction pattern. Each surface has three cards — an Intl-zone reach check, a `Temporal.Now.timeZoneId()` reach check, and a full Date/Intl/Temporal parity signature — plus a native-method fidelity card. Blob / data / nested workers are patched on every engine (constructor interception) and live under `timezone-stealth`; URL-based / SharedWorker / importScripts / module workers are patched only on Firefox (`filterResponseData`) and reclassify to `known-limitations` on Chromium/Safari; ServiceWorkers are always `known-limitations`.

| Surface                                                   | What's tested                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Blob-URL / data-URL / nested Worker                       | Reported Intl zone, Temporal zone, and full parity signature match the main thread (all engines)                                                                                                                                                                                                                                      |
| URL-based classic / SharedWorker / importScripts / module | Same, on Firefox; documented reach limitation on Chromium/Safari                                                                                                                                                                                                                                                                      |
| ServiceWorker                                             | Same, documented as a known limitation (stable browser-managed URL rules out interception)                                                                                                                                                                                                                                            |
| Full parity signature                                     | Intl zone, `getTimezoneOffset`, ambiguous/multi-arg construction, `Date.parse`, all local getters, a `setHours` round-trip, the formatter family, and `Temporal.Now` — every field must equal the main thread's                                                                                                                       |
| Native-method fidelity (per surface)                      | Every override in the worker has no own `prototype`, is not constructable, and matches native `name` / `length` / `[native code]` toString; the two constructors stay constructable. Served-surface cards **skip** when the payload didn't reach the worker (unpatched = vacuously native), deferring to that surface's timezone card |

### Constructor Subclassing Tests (`new.target`)

Validates that replacing `Date` and `Intl.DateTimeFormat` preserves native constructor semantics (see [Constructor subclassing fidelity](#constructor-subclassing-fidelity-newtarget)):

| Surface                                   | What's tested                                                                              |
| ----------------------------------------- | ------------------------------------------------------------------------------------------ |
| `class X extends Date {}`                 | `new X() instanceof X` and `Object.getPrototypeOf(new X()) === X.prototype`                |
| `Reflect.construct(Date, [], F)`          | Result's prototype is `F.prototype`                                                        |
| `class X extends Intl.DateTimeFormat {}`  | Same subclass-prototype fidelity, with the spoofed zone still applied through the subclass |
| Iframe realm (Date + Intl.DateTimeFormat) | Same checks against a same-origin iframe's constructors                                    |
| Worker realm (Date + Intl.DateTimeFormat) | Same checks inside the worker payload, with the spoof still intact                         |

## Injected Script Architecture

The injected script runs in page context and overrides browser APIs. It's organized as modular TypeScript files bundled into a single IIFE by Vite.

### Module Initialization Order

Order matters — each module depends on the ones before it. Every document the script runs in installs all of them, frames included (see [Iframe patching](#iframe-patching)).

0. **seed** — listener for the static early seeds, installed with the settings listener so it's ready before the registered seed files run (see [Opaque frames and early seeds](#opaque-frames-and-early-seeds))
1. **function-masking** — `toString` masking infrastructure
2. **state** — Original API references captured at import time
3. **date-constructor** — Global `Date` replaced
4. **settings-listener** — listener for settings updates on the private channel
5. **geolocation** — `getCurrentPosition`, `watchPosition`, `clearWatch`
6. **permissions** — `navigator.permissions.query`
7. **timezone-overrides** — `getTimezoneOffset`, `Intl.DateTimeFormat` constructor + `resolvedOptions`
8. **date-formatting** — `toString`, `toDateString`, `toTimeString`, `toLocale*`
9. **date-getters** — `getHours`, `getMinutes`, `getSeconds`, `getDate`, `getDay`, `getMonth`, `getFullYear`
10. **date-setters** — `setHours`, `setMinutes`, `setSeconds`, `setDate`, `setMonth`, `setFullYear`
11. **temporal** — `Temporal.Now.*` (feature-detected, no-ops if unavailable)
12. **document-overrides** — `Document.prototype.lastModified` getter
13. **iframe-patching** — `contentWindow`/`contentDocument` getter overrides
14. **dom-insertion** — DOM method wrapping + MutationObserver fallback
15. **worker-patching** (skipped in third-party frames; installed in opaque documents the page made, see Known Limitations #4) — `Worker` / `SharedWorker` constructor wrappers that prepend the `SPOOF_CORE` payload to blob / data / nested workers (all engines), hold dedicated inline workers created before settings arrive in a relay (`worker-relay.ts`), and announce URL-based worker requests to the background for the Firefox `filterResponseData` path

### Key Modules

#### state.ts

Centralized mutable state and original API references. All originals captured at module load time before any overrides.

Exports:

- `spoofingEnabled`, `spoofedLocation`, `timezoneData`, `settingsReceived` — mutable state with setter functions
- `OriginalDate`, `OriginalDateParse`, `OriginalDateTimeFormat` — pristine constructors
- `originalGetTimezoneOffset`, `originalToString`, `originalGetHours`, etc. — unbound prototype methods
- `nativeFractionalOffset` — whether native `getTimezoneOffset` keeps the seconds of a pre-standard-time offset, probed from the originals at load ([Sub-minute historical offsets](#sub-minute-historical-offsets)); drives the `getTimezoneOffset` override and is baked into worker payloads
- `componentsViaShortOffset` — which path the local getters and `toString` family use to derive local time (epoch shift by the Intl shortOffset on V8 / JavaScriptCore, `formatToParts` on SpiderMonkey); keyed on the SpiderMonkey-only `InternalError` global, and independent of `getTimezoneOffset` precision
- `overrideRegistry` — `Map<Function, string>` for toString masking
- `explicitTimezoneInstances` — `WeakSet<Intl.DateTimeFormat>` for self-interference prevention

#### function-masking.ts

Anti-fingerprinting infrastructure. Key exports:

- `initFunctionMasking()` — Installs `Function.prototype.toString` override. Must be called first.
- `registerOverride(fn, nativeName)` — Register a function in the override registry
- `disguiseAsNative(fn, nativeName, length)` — Set name/length, delete prototype
- `stripConstruct(fn)` — Wrap in method shorthand to remove `[[Construct]]` and `prototype`
- `installOverride(target, prop, overrideFn)` — Full install: register, disguise, define property. Auto-wraps function expressions via `stripConstruct`.

### `blob:` pages

A top-level `blob:` page made by an http(s) site runs with that site's origin, so it is judged as that site's root URL (`pageUrlForScope`) for protection, Filters and per-site locations. Path-scoped entries don't match it. A page can send itself to a `blob:` URL with no click, so treating these as restricted gave any page the real location and time zone. The tab's URL is hidden from the background there (`blob:` matches no host permission), so it asks the top frame's content script (`tabPageUrl`). A `blob:null/` page (one with an opaque origin, such as a sandboxed frame's pop-up) names no site, so it's protected with the main location unless Filters is in Allowlist mode. That holds in Denylist mode even when the page that opened it is on the Denylist, and when that page has a per-site location the pop-up still gets the main location. Its URL doesn't say which site made it, and knowing would mean tracking every pop-up's opener. A pop-up that can't be traced to a site can't be given real values for one site's sake: those values would then reach every site that isn't on the Denylist. `blob:` URLs from extension origins stay restricted.

### Windows the page opens

`window.open()` and `document.open(url, name, features)` return a window before any content script of its own has run, on an `about:blank` document the opener can read. The injected script wraps both (`src/content/injected/window-open.ts`) and gives a window still on `about:blank` the same overrides a same-origin iframe gets, before the page gets it. As with an iframe, a same-origin page the window then loads keeps them underneath its own content script's. A window that has already moved on is left to its own content scripts, and a cross-origin window can't be read, so it isn't touched. A pop-up that is later sent to `about:blank` runs its own scripts there, and the background judges it by the page that made it, whose origin it has (not on Safari, which runs no extension script in a top-level `about:` page; see Known Limitations #4). `window.open("", name)` can also return the window of a named `<object>`, `<embed>` or frameset `<frame>`, which its own content scripts may already have patched and the page may have changed; the opener's patch computes local time from its own view (see [Iframe patching](#iframe-patching)), so local times there stay right (`tests/e2e/named-windows.spec.ts`). `tests/e2e/window-open.spec.ts` covers it, including a sign-in style popup.

### Built-ins the page can replace

A page can replace any built-in after the extension has installed, and the replacement is handed whatever is called through it. So the injected script and the worker payload capture every built-in they use before any page script runs (`src/shared/intrinsics.ts`, and the block at the top of `SPOOF_MASK_HELPERS`), and look none up afterwards: no `.call` / `.apply`, live `Reflect`, prototype methods on their own values, `for...of` or spread. Matching, replacing and splitting strings use only the captured `RegExp.prototype.exec`, `indexOf` and `slice`, never `test`, `match`, `replace`, `split` or the `Symbol` methods they look up, and an array handed to a native that iterates it (`new Blob(parts)`) carries its own iterator. Accessors the page puts on `Object.prototype` or `Array.prototype` are kept out of GeoSpoof's own reads, writes, copies and JSON this way: an argument past the end is not read; arrays are copied without the `constructor` and `Symbol.species` lookups and grown by defining their own indexes; option objects GeoSpoof builds for a native (formatter options, observer, listener and event options, Blob options) have no prototype; `toJSON` results define their keys; stats entries are cleared only where they have the field; JSON is made from copies with no prototype; and the PositionOptions dictionary is read once, member by member in WebIDL's order, into a copy everything after uses. The error-report listeners read an `error` event's or a rejection's fields with the browser's own `ErrorEvent`, `PromiseRejectionEvent` and `Event` getters, captured at install, and an error's `stack` only as its own property. `tests/e2e/inherited-accessors.spec.ts` compares the accessor calls of each spoofed API with the same browser without the extension. The DOM readers that frame patching and the settings listener depend on are captured too. Without this a few lines of page script could read the real time zone and location: a replaced `Reflect.construct` was handed the native `Intl.DateTimeFormat`. `tests/e2e/intrinsics.spec.ts` hooks everything it can reach and fails on any call from the extension.

#### safe-random.ts

Randomness the page can't observe. Overrides must never call the page's `Math.random`: a page can wrap it and see calls native code never makes, and its xorshift128+ stream (V8, SpiderMonkey, JavaScriptCore) is predictable, so a consumed value shows as a skip.

- `randomUnit()` — Uniform float in [0, 1) with 53 bits of entropy from `crypto.getRandomValues`, captured and bound at module load into a pre-allocated `Uint32Array`. Returns `0.5` if `crypto` is missing rather than falling back to `Math.random`.

#### timezone-helpers.ts

Pure utility functions (no side effects on globals):

- `getIntlBasedOffset(date, timezoneId, fallback)` — Resolve UTC offset via `Intl.DateTimeFormat` with `shortOffset`
- `formatGMTOffset(offsetMinutes)` — Convert offset to `GMT±HHMM` string, in whole minutes truncated toward zero as every engine prints it
- `getLongTimezoneName(date, timezoneId)` — The zone name `toString` prints for a date (e.g. "Pacific Daylight Time"), as the engine names it (`src/shared/zone-name.ts`)
- `isAmbiguousDateString(str)` — Whether this engine reads the string as local time (`src/shared/date-string-zone.ts`)
- `computeEpochAdjustment(parsedDate, timezoneId, fallback, source?)` — Compute the ms adjustment that turns a local string's real-zone instant into the spoofed zone's, through `spoofedLocalToUtc`
- `parseGMTOffset(gmtString)` — Parse `GMT+5:30` style strings to minutes
- `validateTimezoneData(tz)` — Runtime type guard for TimezoneData

#### geolocation.ts

Installs geolocation and position/coordinate overrides on `Geolocation.prototype`, `GeolocationPosition.prototype`, `GeolocationCoordinates.prototype` and, where Chromium has it, the `<geolocation>` element's `position` getter. Key exports:

- `installGeolocationOverrides()` — Installs `getCurrentPosition` / `watchPosition` / `clearWatch` on `Geolocation.prototype`, plus prototype-level accessor and `toJSON` installers so spoofed instances have zero own properties (matching native layout — `Object.getOwnPropertyNames(pos)` returns `[]`).
- `getPaddedCoords(location)` — Returns a padded coordinate pair for the given raw spoofed location. Pads values with fewer than 7 decimal places by appending a ±5mm jitter (well below any accuracy a user could configure), caches per unique raw pair, and is shared with `iframe-patching.ts` so main-window and iframe paths emit identical values. Closes the "suspiciously round spoofed coordinates" detection vector.

All randomness here (coordinate jitter, fix latency, watch intervals) comes from `safe-random.ts`, never the page's `Math.random`.

Spoofed positions are allocated via `Object.create(GeolocationPosition.prototype)` with coordinate/timestamp values stored in a module-level `WeakMap<object, slots>`. Prototype getters consult the WeakMap for our instances and fall through to the native getters for pristine browser-allocated objects.

#### document-overrides.ts

Overrides `Document.prototype.lastModified` to reformat the native string in the spoofed timezone. Key exports:

- `installDocumentOverrides()` — Installs the `lastModified` getter override on the top-level `Document.prototype`.
- `installLastModifiedOverride(documentProto)` — Installs the override on any `Document.prototype` (used by `iframe-patching.ts` for iframe realms).

The override parses the native `"MM/DD/YYYY HH:MM:SS"` string (which is in the real system timezone), recovers the UTC epoch, and reformats it in the spoofed timezone using `Intl.DateTimeFormat` via `formatToParts`. On Chromium it also runs where the engine owns Date/Intl (`engineTimezoneData`) and where nothing is spoofed, and it parses with the OS offset read from a blank document (`new Document()`, which parses nothing, so no Trusted Types sink is involved) whenever the engine's offset differs from it (`emulatedOsOffset`), whatever the payload's `engineTimezone` says. With nothing spoofed and the engine on the OS zone it returns the native string.

#### iframe-patching.ts

Per-iframe realm patcher. When a same-origin iframe window is first accessed, `patchIframeWindow` installs eleven sections of overrides on that iframe's realm, then moves each override it installed onto the iframe's own `Function.prototype` (`adoptOverridesInto` in `function-masking.ts`), so `Object.getPrototypeOf(f)` and `f.toString` are the iframe's, as for its natives:

1. `Function.prototype.toString` — native-[native code]-reporting mask
2. Geolocation — `getCurrentPosition` / `watchPosition` / `clearWatch` on the iframe's `Geolocation.prototype`
3. Permissions — `query` on the iframe's `Permissions.prototype`, returning a prototype-linked `PermissionStatus` with `state: "granted"` for geolocation
4. Intl — `Intl.DateTimeFormat` constructor + `resolvedOptions` on the iframe's realm
5. Date — full spoofing-aware `Date` constructor + `Date.parse` on the iframe's realm
6. Date.prototype methods — full per-method overrides on the iframe's `Date.prototype` via the parameterized installers from `date-getters.ts`, `date-setters.ts`, `date-formatting.ts`, and `timezone-overrides.ts`. Captures the iframe realm's native methods for fallback paths so each realm stays self-contained.
7. Temporal — `Temporal.Now.{timeZoneId,plainDateTimeISO,plainDateISO,plainTimeISO,zonedDateTimeISO}` when available
8. Nested-iframe cascade — iframe-realm copies of `HTMLIFrameElement.prototype.{contentWindow,contentDocument}` getters, `Node.prototype.{appendChild,insertBefore,replaceChild}`, `Element.prototype.{append,prepend,replaceWith,insertAdjacentElement,insertAdjacentHTML}`, the `innerHTML` setter, plus a `MutationObserver` on the iframe's own `documentElement`. This causes a nested iframe created from inside the outer iframe to trigger `patchIframeWindow` on itself recursively — so grand-nested iframes get the same treatment, and so on.
9. Document — `Document.prototype.lastModified` getter override on the iframe's realm
10. RTCPeerConnection — iframe-realm copy of the top-level WebRTC override, including the `webkitRTCPeerConnection` alias
11. Workers — the iframe's own `Worker` / `SharedWorker` constructors and `URL.createObjectURL` tracking (`installWorkerPatchingOn` in `worker-patching.ts`), so inline workers started through them get the payload. They aren't held before the settings arrive (Known Limitations #1).

Cross-origin iframes throw `SecurityError` on any access and are silently skipped. All shape/descriptor checks in the cascade use tag-name / duck-typing rather than `instanceof`, because elements created in the iframe's realm are not instances of the top-level constructors.

#### temporal.ts

Feature-detected Temporal API overrides. Overrides `Temporal.Now` methods when available:

- `timeZoneId()` — returns spoofed identifier
- `plainDateTimeISO()`, `plainDateISO()`, `plainTimeISO()`, `zonedDateTimeISO()` — pass spoofed identifier when no explicit timezone argument provided

#### worker-patching.ts

Wraps the `Worker` and `SharedWorker` constructors so worker realms receive the spoofing payload. For blob / data / nested workers, classic or module, it prepends `SPOOF_CORE` at construction time (every engine) and recursively wraps `self.Worker` inside each worker so nested inline workers to any depth are covered (a `blob:` URL the worker didn't make is read as the page reads one; URL-based nested workers pass through). A dedicated blob / data worker created before the settings arrive goes to `worker-relay.ts` instead, which returns a real `Worker` running a relay and starts the page's code inside it, with the payload, once they do. For URL-based workers it announces the URL to the background (`ANNOUNCE_WORKER_FETCH`) and passes the original URL through, so the Firefox `webRequest.filterResponseData` listener can prepend the payload at the network layer. Skipped in cross-origin frame contexts.

#### worker-relay.ts

Holds dedicated inline workers created before settings arrive: the relay source (`RELAY_SOURCE`), the check that settings haven't arrived yet (`relayApplies`), the Trusted Types and shared-memory checks and the pending list (`createRelayedWorker`), the flush when the settings are applied (on Firefox through a start queue: at most `FIREFOX_HELD_WORKER_CAP` nested starts in progress at once), and the timeouts (an early worker starts without the payload once the settings are more than 3 seconds late). See [Known Limitations](#known-limitations) #1.

#### worker-data-url.ts

Reads a worker's or worklet's URL and options as the browser does: the URL parsed against the document's base URL (`parseScriptUrl`, `documentBaseUrl`, read with a getter captured before page scripts run, after the options), and the options read once (`copyOptions`). Decodes `data:` URLs as the fetch `data:` URL processor does (`decodeDataUrl`), and composes a patched `data:` URL from a page's `data:` URL, with Chromium's 2,000,000-character guard (`MAX_DATA_URL`, `DATA_URL_LIMIT`) on the parsed URL; used by the relay and the nested wrapper (`COMPOSE_DATA_SOURCE`).

#### worker-payload.ts

Defines `SPOOF_CORE` — the self-contained ES5 spoofing payload injected into worker scopes — and `buildStandaloneWorkerPayload(identifier, locale, fractionalOffset)`, which wraps it in an IIFE with the spoofed IANA id, the locale, and the `getTimezoneOffset` precision decision ([Sub-minute historical offsets](#sub-minute-historical-offsets)) substituted. Shared by both `worker-patching.ts` (content-script path) and `src/background/worker-request-filter.ts` (Firefox `filterResponseData` path) so both paths inject byte-identical behavior. Provides full main-realm parity — `Date` constructor / `Date.parse`, `getTimezoneOffset`, local getters and setters, `getMilliseconds`, the formatter family, `Intl.DateTimeFormat` + `resolvedOptions`, and `Temporal.Now.*` — with `new.target`-aware constructors and, via the `__nativeMethod` concise-method wrapper, native method shape (no `prototype` / `[[Construct]]`, correct `name` / `length` / `[native code]` toString). See [Worker-scope overrides](#worker-scope-overrides-spoof_core).

### Content Script → Injected Script Communication

Uses `CustomEvent` on `window`. CSP-safe.

The page shares `window`, so the event names are random per document: a name fixed at build time is public in every shipped copy, and a page could forge settings or seeds with it. The content script and the injected script both run at `document_start`; the first appends a comment with the names to the root element, and the second takes them and removes it at once (`src/shared/channel.ts`). If no second script comes, the comment is removed before any script of the document's runs. The seed files run next, in the content script's isolated world, and take the seed name from the content script's own global there (`src/shared/seed/event.ts`), which no page script and no other frame can read. Until the issue #295 follow-up the seed files ran in the page's world and read the name from the comment, so it stayed until the page's first script. In the initial `about:blank` of a frame that a `data:` or cross-origin frame creates, the browser runs all these scripts synchronously inside the creating script's `append`, so that script could read the comment as soon as `append` returned on Chromium, with protection on or off; Firefox removed it early there, so the seed files found nothing (see Known Limitations #4). No event is used for the handoff, because a page can attach listeners to a same-origin frame or popup before it loads, and no attribute, because the page's markup could already have set it.

**The injected settings listener runs no code the page can reach** (`src/content/injected/channel.ts`). While it runs, `window.event` is the settings event, so any page function it called could read the private name. It only takes `detail` with captured built-ins and applies it in a microtask, after the dispatch. Location and permission calls made before the settings arrive are held with plain callbacks, not promises.
**`document.open` erases every listener on the window**, including `document.write`'s implicit open on a frame with no parser. So the injected settings listener and the content script's worker-announce listener are added again after it, from a mutation observer on the document (`src/shared/document-open.ts`, not Safari). Before that, an `about:blank` frame a `data:` frame wrote into never received the settings on Firefox (see Known Limitations #4).

Limits:

- **Safari** pairs the two manifest scripts the same way. Its seed files run between them, so the injected script asks for them again (see [Opaque frames and early seeds](#opaque-frames-and-early-seeds)). `tests/safari/channel.test.ts` covers the pairing in jsdom; only a device shows that Safari runs both scripts early enough to pair.
- A same-origin parent or opener that watches a new document before it has a root element can read the handoff comment (it can already take native functions from that document).
- A Firefox tab already open when the extension is installed or updated gets these scripts late, where a page written for it could read the comment; reload the tab.

```typescript
interface SettingsEventDetail {
  enabled: boolean;
  location: Location | null;
  timezone: Timezone | null;
  engineTimezone?: boolean; // Engine-level Spoofing: keep native Date/Intl where the engine reports `timezone`
  engineTimezoneSettled?: boolean; // false: an older zone command can still land, so keep the injected overrides
}
```

`location.accuracy` is resolved in the content script from the accuracy setting and the per-install seed. Neither is sent to the page, where the seed would identify the install across sites.

On Firefox, `cloneInto()` is used to make the detail object accessible across content-script / page-context boundaries.

The [settings revision](#settings-revision) that pushes and `GET_SETTINGS` replies carry stays in the content script; it's never part of the event detail.

The early seed files dispatch a second event, whose `detail` is a string: `s:a` or `s:t` (scope), `z:<zone>`, `l:<tag>|<languages>`, or `w:1` (`src/shared/seed/catalog.ts`).

### Hosted Safari activation handshake

The isolated-world content script also owns a deliberately narrow `window.postMessage`
handshake for the iOS onboarding page. It is active only in the top frame at
`https://geospoof.com/activate` or `https://www.geospoof.com/activate` (an optional
trailing slash and query parameters are allowed). Development-mode Safari bundles also
accept the exact loopback origins `localhost:3000` and `127.0.0.1:3000` over HTTP or
HTTPS so the hosted flow can be exercised locally. Production bundles never enable
those loopback origins.

The page sends a random, per-load nonce:

```typescript
{
  source: "com.geospoof.activation-page";
  type: "GEOSPOOF_ACTIVATION_PING";
  protocolVersion: 1;
  nonce: string;
}
```

The content script responds only after background settings have loaded, protection is
enabled, and a spoofed location exists:

```typescript
{
  source: "com.moonloaf.geospoof.extension";
  type: "GEOSPOOF_ACTIVATION_READY";
  protocolVersion: 1;
  nonce: string;
}
```

Both the page origin and `event.source === window` are checked, and the response is
bound to the request nonce. No coordinates, settings, entitlement, install identifier,
or other user data are sent. Silence is intentionally ambiguous: it can mean the
extension is absent, lacks website access, is blocked by restrictions, is still loading,
or does not currently have protection plus a location enabled. The activation page must
therefore describe silence as “not detected yet,” never as proof that the extension is
disabled.

After Safari returns a spoofed location successfully, the page offers
`geospoof://onboarding/safari-complete`. The iOS `SceneDelegate` routes that URL for both
cold and warm app opens through a process-local, one-shot `AppRouter` request. An active
first-run or debug onboarding flow consumes the request and presents the native
“Safari is ready” screen; users who already completed onboarding simply return to the
app. The custom URL is navigation, not a security attestation—the nonce-bound extension
handshake and successful browser geolocation read are the proof shown by the hosted page.

## Message Types and Payloads

The extension uses `browser.runtime.sendMessage` and `browser.runtime.onMessage` for inter-component communication. All messages follow this structure:

```typescript
{
  type: string,      // Message type identifier
  payload?: object   // Message-specific data
}
```

### Popup → Background Messages

#### SET_LOCATION

```typescript
{ type: "SET_LOCATION", payload: { latitude: number, longitude: number } }
```

Side effects: Calculates timezone (local lookup via browser-geo-tz boundary data fetched from geospoof.com), performs reverse geocoding, saves to storage, broadcasts to all content scripts, updates badge. The automatic VPN syncs (startup and auto-resync) store their location only if VPN sync is still on when the write runs, so a manual location set during their network calls is kept.

#### SET_PROTECTION_STATUS

```typescript
{ type: "SET_PROTECTION_STATUS", payload: { enabled: boolean } }
```

Side effects: Saves status, updates badge (green/gray), broadcasts to content scripts.

#### SET_WEBRTC_PROTECTION

```typescript
{ type: "SET_WEBRTC_PROTECTION", payload: { enabled: boolean } }
```

Side effects: Configures browser privacy API settings, saves to storage.

#### GEOCODE_QUERY

```typescript
{ type: "GEOCODE_QUERY", payload: { query: string } }
```

Response: `{ results: [{ name, latitude, longitude, city, country }] }`
Error: `{ error: "TIMEOUT" | "NETWORK" | "NO_RESULTS", message: string }`

#### GET_SETTINGS

```typescript
{
  type: "GET_SETTINGS";
  payload?: { topFrame?: boolean }; // content scripts: window.top === window
}
```

Response depends on the sender:

- **Extension pages** (the popup, including the popup opened as a tab on Android) get the complete `Settings` object.
- **Content scripts** get the `UpdateSettingsPayload` for their top-level page, with no list keys. The top-level URL is `topLevelUrlForSender` in `src/background/sender-page-url.ts`: a top-level document is judged by its own URL (`sender.url`), and a subframe by its tab's (`sender.tab.url`). A document counts as top-level when `sender.frameId === 0`, or when it's prerendering (`documentLifecycle: "prerender"`, Chrome) and sent `topFrame: true`, because a prerendered page's outermost frame has a non-zero `frameId`. For the active top frame, a same-origin `tab.url` wins, since Firefox fixes `sender.url` when the content script starts and a History API navigation can't leave the origin. A missing `sender.url` falls back to `tab.url`. A subframe of a prerendering document, or a prerendering document with no `sender.url`, can't name its top-level page, so it follows `tab.url` for Filters and the main location but gets no per-site location (`isUndeterminedPrerenderedFrame`, [Known Limitation 14](#known-limitations)). The toolbar badge and title always follow `tab.url`, the page the user sees. With Engine-level Spoofing on, the reply sets `engineTimezone: true` as the broadcast does, except to a prerendering document, which the tab's debugger session doesn't reach.

**Adoption.** A subframe's settings follow its tab's top page, so in Chromium and Safari a same-origin subframe's content script starts, at `document_start`, with the payload its parent frame's content script already applied (`src/content/frame-adoption.ts`). It takes the payload only from a property the parent's content script set on its own isolated-world `window`, which page scripts can't read or set, and only in the shape that script writes; anything else the parent's window shows under that name belongs to the page and is ignored, and the frame waits for its own settings. Its first scripts then read the page's settings even where no early seed reaches them (an Allowlist entry with a port or path, site lists over the registration limit). It still sends its own request, and the newer revision wins, except while Chrome prerenders the page: then a payload adopted from the prerendered page is kept over a reply or push that isn't newer, until the page is shown (Known Limitation 14). Firefox gives each frame's content script its own sandbox, so nothing is adopted there. A cross-origin parent can't be read, and a pop-up never adopts from its opener.

Content scripts send it at `document_start`, again when a page is restored from the back/forward cache (`pageshow` with `persisted`), and once when a prerendered page is shown (`prerenderingchange`, Chrome). On Safari they also send it when the page is returned to (`visibilitychange` to visible, or window `focus`, at most once a second), because a change made in the GeoSpoof app reaches Safari with no tab event, and this request is what makes the background adopt it. The reply to a content script also carries `revision`, the [settings revision](#settings-revision) it was built from. A content script applies a reply only if it sent no newer request since, and the reply's revision isn't lower than one it has already applied.

#### COMPLETE_ONBOARDING

```typescript
{
  type: "COMPLETE_ONBOARDING";
}
```

#### SYNC_VPN

```typescript
{ type: "SYNC_VPN", payload?: { forceRefresh?: boolean } }
```

Detects the public exit IP, geolocates it, applies the location (with timezone hint), and stores the location and `vpnSyncEnabled: true` in one write. Clears per-endpoint cooldowns first so every endpoint gets a fresh shot. `forceRefresh` bypasses caches and in-flight dedup (the Re-sync button).
Response: `{ latitude, longitude, city, country, ip }` or `{ error: "IP_DETECTION_FAILED" | "GEOLOCATION_FAILED" | "IP_BLOCKED" | "NETWORK", message }`. See [VPN_SYNC.md](VPN_SYNC.md).

#### DISABLE_VPN_SYNC

```typescript
{
  type: "DISABLE_VPN_SYNC";
}
```

Clears the IP-geo cache and `lastSyncedIp`, sets `vpnSyncEnabled: false`, and nulls `location` / `timezone` / `locationName`.

#### CLEAR_LOCATION

```typescript
{
  type: "CLEAR_LOCATION";
}
```

Nulls `location` / `timezone` / `locationName` and broadcasts to content scripts.

#### CHECK_TAB_INJECTION

```typescript
{ type: "CHECK_TAB_INJECTION", payload: { tabId: number } }
```

Response: `{ injected: boolean, error: string | null }`.

#### SET_DEBUG_LOGGING / SET_VERBOSITY_LEVEL / SET_THEME / SET_SHOW_ADDRESS

```typescript
{ type: "SET_DEBUG_LOGGING", payload: { enabled: boolean } }
{ type: "SET_VERBOSITY_LEVEL", payload: { level: string } }
{ type: "SET_THEME", payload: { theme: "system" | "light" | "dark" } }
{ type: "SET_SHOW_ADDRESS", payload: { enabled: boolean } } // popup display only
```

#### SAVE_FAVORITE / REMOVE_FAVORITE / RENAME_FAVORITE

```typescript
{ type: "SAVE_FAVORITE", payload: { id, latitude, longitude, city, country, displayName, label } }
{ type: "REMOVE_FAVORITE", payload: { id: string } }
{ type: "RENAME_FAVORITE", payload: { id: string, label: string } }
```

Response: `{ success: true }` or `{ error: "AT_CAPACITY" | "STORAGE_ERROR" }`. Capacity is 50 (`MAX_FAVORITES`); saves dedupe by coordinates rounded to 4 decimal places. Each runs as one settings write (load, change and save together), so overlapping changes don't lose each other.

#### SET_PRECISION

```typescript
{ type: "SET_PRECISION", payload: { precision: { mode: "exact" } | { mode: "approximate", radiusMeters: number } } }
```

Repairs the value through `validateLocationPrecision` (unknown mode → exact; radius clamped to 50–50,000 m), persists it, and broadcasts to content scripts.
Response: `{ success: true }` or `{ error: "STORAGE_ERROR" }`.

#### SET_PRECISION_CADENCE

```typescript
{ type: "SET_PRECISION_CADENCE", payload: { cadence: "never" | "session" | "hour" | "day" } }
```

Any other value (including `"page"`) is stored as `"never"` and still returns `{ success: true }`. A non-Never cadence persists a valid `precisionSeed` when none is stored; a valid stored seed is never changed, and `locationPrecision` is never touched. Switching to `hour` or `day` starts from the clock's current bucket; re-selecting the current cadence keeps the held one. After the save it re-registers the Firefox bootstrap, broadcasts, and creates (hour, day) or clears (never, session) the `precision-rollover` alarm. See [Location precision and cadence](#location-precision-and-cadence). Implemented by `applyPrecisionCadence`, which the Safari app bridge also calls.
Response: `{ success: true }`; `{ error: "STORAGE_ERROR" }` when the save fails (nothing changes); or `{ error: message }` when the broadcast fails (the save and the alarm stand).

#### SAVE_SITE_LOCATION / REMOVE_SITE_LOCATION

```typescript
{
  type: "SAVE_SITE_LOCATION",
  payload: {
    id?: string,                          // present when editing; an unknown id saves a new entry
    patterns: string[],                   // host-only patterns; re-parsed and deduped
    latitude: number,
    longitude: number,
    locationName?: LocationName | null,   // omitted or null: keep the stored name when the coordinates are unchanged, else reverse-geocode
    label?: string | null                 // omitted keeps the stored label; null or "" clears it
  }
}
{ type: "REMOVE_SITE_LOCATION", payload: { id: string, pattern?: string } }
```

`SAVE_SITE_LOCATION` validates the coordinates and every pattern (`parseSiteLocationPattern`), rejects a pattern another entry owns and a new entry past the cap, then resolves the time zone. A pattern-only edit keeps the stored zone; a longitude estimate (`fallback: true`) is refused, never stored. Because a concurrent save, VPN resync, or app adoption can land during the lookups, it re-loads settings and re-checks conflicts and capacity before writing. It then broadcasts, re-badges, and re-syncs Chromium's engine-level spoofing; the save itself pushes `REGION_UPDATE` and re-registers the Firefox bootstrap. Both handlers deliver this way, and because the change is already stored by then, a delivery step that fails (for example `tabs.query` rejecting) is logged, the other steps still run, and the response is still success.

`REMOVE_SITE_LOCATION` with a `pattern` removes just that pattern (the popup's "Use main location" for one site of a multi-site entry), and the entry goes with its last pattern. Without one it removes the entry. An unknown id or pattern is a no-op success. The popup offers "Use main location" only when removing the winning pattern changes just this site and leaves it on the main location: a main location is set (`settings.location` isn't null), the pattern is the site's own (its identity is the host's or `suggestSiteLocationPattern`'s), and with it removed `resolveSiteSettings` gives the page no site location. Otherwise the Main-tab line shows only Edit.

Both handlers and the Safari bridge's adoption write the list through one queue (`src/background/site-location-queue.ts`). A save's re-load, re-check, write, and delivery run as one job, a remove runs entirely as one, and so does adoption's load and write. Two overlapping changes therefore can't both read the same list and have the later write erase the earlier one. The time-zone and place-name lookups run outside the queue, so a save that changes coordinates can reach the queue after a remove or save sent later. Each save and remove is therefore stamped with its arrival time in milliseconds, and a save whose entry was already written by a later-stamped remove or save writes nothing and returns `SUPERSEDED`: the later user action wins. A save sent after a remove still wins over it, and recreates the entry. On Safari, an app snapshot that changes or removes an entry stamps it with the snapshot's `updatedAt`, never later than the moment it's adopted. A save still on its lookups that arrived before the app's action then returns `SUPERSEDED`, and one that arrived after it still wins. A save sent after the adoption always wins, even if the device clock steps back. Removes are never superseded. While a save is in flight, the popup also disables that entry's ✕ and "Use main location", so only another popup can send such a remove. Underneath, every settings write goes through `updateSettings` or `updateSettingsWith`, which load, merge, and save the whole settings object one write at a time (`runSettingsWrite` in `src/background/settings.ts`), and the startup migration's save runs the same way. So a write to another field, such as a VPN resync's location or an app adoption's Filters, can't restore an older list, and a list write can't drop that field.

Response: `{ success: true, id: string }` or `{ error: SiteLocationErrorCode, pattern?: string, ownerId?: string }`:

| Error                  | When                                                                                                                   |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `INVALID_PATTERN`      | A pattern isn't a valid site-location pattern, or the list is empty. `pattern` names the bad one                       |
| `PATTERN_IN_USE`       | Another entry already has the pattern. `pattern` and `ownerId` name it                                                 |
| `AT_CAPACITY`          | A new entry would exceed `MAX_SITE_LOCATIONS` (50)                                                                     |
| `TOO_MANY_PATTERNS`    | More than `MAX_PATTERNS_PER_SITE_LOCATION` (10) distinct patterns                                                      |
| `INVALID_LOCATION`     | The coordinates aren't finite or are out of range                                                                      |
| `TIMEZONE_UNAVAILABLE` | The lookup failed or returned only a longitude estimate                                                                |
| `STORAGE_ERROR`        | `storage.local.set` rejected                                                                                           |
| `SUPERSEDED`           | Save only: a remove or save of the same entry sent later, or a newer app change, was written first. Nothing is written |

`patterns` may also hold [entry forms](#filter-and-site-location-entry-forms) (`=host`, `geosite:`, `list:`), parsed with `parseSiteLocationEntry`. A group or link token's data is built before the write (`withSiteGroupData`); when that fails nothing is written and the response is `{ error: SiteGroupErrorCode, pattern: token, skipped? }` (table below). Where `siteGroupsAvailable()` is false, a new exact, group or link entry is `INVALID_PATTERN`; ones already stored are kept.

#### Site group errors (ADD_SCOPE_SITE, SAVE_SITE_LOCATION)

`ADD_SCOPE_SITE` accepts every [entry form](#filter-and-site-location-entry-forms) (`parseFilterEntry`). For a group or link it answers `{ success: true, siteGroup: { count, skipped } }`, or `{ error, token, skipped? }`. Nothing is stored on any of these errors:

| Error            | When                                                                         |
| ---------------- | ---------------------------------------------------------------------------- |
| `UNKNOWN_GROUP`  | No catalog list has that name (or no catalog loads at all)                   |
| `EMPTY_GROUP`    | The list has no entries carrying every requested `@attr`                     |
| `LINK_FAILED`    | The download failed: network, HTTP status, 30 s timeout, or a non-https hop  |
| `LINK_EMPTY`     | The list has no usable entries; `skipped` counts the rules that weren't used |
| `LINK_TOO_LARGE` | Over 10 MB or 250,000 entries                                                |
| `STORAGE_FULL`   | The stored group data would pass its 5,000,000-character cap                 |

#### GET_SITE_GROUPS / GET_SITE_GROUP_INDEX / UPDATE_SITE_GROUPS

```typescript
{
  type: "GET_SITE_GROUPS";
} // → SiteGroupsResponse
{
  type: "GET_SITE_GROUP_INDEX";
} // → SiteGroupIndexResponse
{
  type: "UPDATE_SITE_GROUPS";
} // → SiteGroupsUpdateResponse ("Update now")
```

- `GET_SITE_GROUPS` returns `{ available, status, groups }`. `available` is `siteGroupsAvailable()`. `status` is `{ release, releasedAt, checkedAt, lastError: "NETWORK" | "INVALID" | null, updating }`. `groups` maps every stored token to its summary (`kind`, `name`, `count`, `skipped`, `updatedAt`, `missingUpstream?`, `lastError?`) plus its framed `d`/`f` strings, which the popup uses to evaluate tokens the same way the background does.
- `GET_SITE_GROUP_INDEX` returns `{ release, lists: [{ name, count }] }` for the picker: every catalog list, by name, with its untagged entry count.
- `UPDATE_SITE_GROUPS` runs a manual refresh (`refreshSiteGroups({ manual: true })`, single-flight) and returns `{ success: true, status }` or `{ error: "NETWORK" | "INVALID" | "NOT_AVAILABLE", status }`. A manual refresh fetches the pointer even when no token is referenced.

The client side of the refresh (pointer, sha256 check, last-good copies) is described in [SITE_GROUPS_DATA.md](SITE_GROUPS_DATA.md#client-refresh-and-integrity).

### Content Script → Background Messages

#### ANNOUNCE_WORKER_FETCH

```typescript
{ type: "ANNOUNCE_WORKER_FETCH", payload: { url: string } }
```

Fire-and-forget. Sent by the content-script Worker wrapper just before handing off to the real constructor, so the Firefox `webRequest.filterResponseData` listener knows the next request for `url` is a worker script. Only same-origin worker URLs are allowlisted; cross-origin workers are never patched.

### Background → Content Script Messages

#### UPDATE_SETTINGS

```typescript
{
  type: "UPDATE_SETTINGS",
  payload: {
    enabled: boolean,
    location: { latitude: number, longitude: number, accuracy: number } | null,
    timezone: { identifier: string, offset: number, dstOffset: number } | null,
    engineTimezone: boolean, // Engine-level Spoofing (Chromium) sets `timezone` in the engine
    engineTimezoneSettled: boolean, // false while an older zone command to the tab can still land
    debugLogging: boolean,
    verbosityLevel: string,
    webrtcProtection: boolean
  },
  revision: number // settings revision the payload was built from; on the envelope, not in the payload
}
```

`revision` is the [settings revision](#settings-revision) of the snapshot the payload was built from. The content script drops a push whose revision is lower than one it has already applied, and applies one that's equal or missing.

#### PING

```typescript
{
  type: "PING";
}
```

Response: `{ pong: true }` — used for injection health checks via `browser.alarms`.

## Settings Schema

Persisted in `browser.storage.local` under the key `"settings"`.

```typescript
{
  enabled: boolean,
  location: { latitude: number, longitude: number, accuracy: number } | null,
  timezone: { identifier: string, offset: number, dstOffset: number, fallback?: boolean } | null,
  locationName: { city: string, country: string, displayName: string } | null,
  webrtcProtection: boolean,
  onboardingCompleted: boolean,
  vpnSyncEnabled: boolean,          // VPN sync is the active location method
  debugLogging: boolean,            // verbose logging toggle
  verbosityLevel: string,           // debug logger threshold (e.g. "INFO")
  theme: "system" | "light" | "dark",
  showAddress: boolean,             // popup's "Show full address"; default true; never bridged or sent to pages
  favorites: Favorite[],            // up to 50 saved locations
  locationPrecision: { mode: "exact" } | { mode: "approximate", radiusMeters: number },
  precisionSeed: number,            // per-install seed for the approximate offset; 0 = unseeded
  precisionCadence: "never" | "session" | "hour" | "day", // default "never"; bridged to the Safari app as a plain string
  version: string,
  lastUpdated: number,              // epoch ms; default 0 (never-saved sentinel — see app-bridge.ts)
  revision: number,                 // strictly increasing per save; never bridged or sent to pages
  siteLocations: SiteLocation[],    // default []; see Per-site locations below
  scopeMode: "all" | "allowlist" | "denylist", // Site Filters mode; default "all"
  allowlist: string[],              // Filters entries (see Entry forms below)
  denylist: string[]
}
```

### Filter and site-location entry forms

`allowlist`, `denylist` and `siteLocations[].patterns` hold canonical strings in four forms. No settings field, schema version or bridge key was added for the last three: they ride in the same arrays.

| Form             | Canonical                                                                                                       | Example                                 |
| ---------------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Typed pattern    | `parsePattern` (Filters) or `parseSiteLocationPattern` (per-site)                                               | `example.com`, `*.ru`, `localhost:3000` |
| Exact address    | `=` + a typed pattern whose host isn't `*` or `*.x`; `=1.2.3.4` canonicalizes to `1.2.3.4`; per-site: no path   | `=mail.example.com`                     |
| Site group       | `geosite:<name>[@<attr>]...`, lowercase, `[a-z0-9!-]`, name ≤ 64, attrs ≤ 32, deduped and sorted; attrs are AND | `geosite:google@cn`                     |
| List from a link | `list:` + `new URL(input).href` without the hash; https only, no credentials, ≤ 2048 chars                      | `list:https://example.com/list.txt`     |

`parsePattern` and `parseSiteLocationPattern` reject the three new forms and are unchanged, so `tests/fixtures/pattern-vectors.json` and `site-location-vectors.json` still hold. The superset parsers are `parseFilterEntry` and `parseSiteLocationEntry` in `src/shared/utils/filter-entries.ts`; `tests/fixtures/site-group-vectors.json` pins their cases, the matcher, the list-format parser and precedence for other implementations. A bare `https://...` with no kind stays a typed pattern; only the popup's add field sends `list:`, when what was typed starts with `list:` or is an `https://` link to a list file (`detectEntryKind`).

**Ports.** A typed pattern's port is the port the page is served on. The URL parser drops a special scheme's default port (`ftp` 21, `http` and `ws` 80, `https` and `wss` 443), so `patternToInits` (`src/shared/utils/scope.ts`) adds a `URLPattern` with port `""` for each scheme the pattern allows whose default is its port: `example.com:80` matches `http://example.com/` but not `https://example.com/`, `example.com:443` the reverse, and `*://example.com:443` also matches `wss://example.com/`. URLPattern itself already drops a literal special scheme's default (`https://example.com:443`). Stored patterns keep the port as typed. A per-site location's Filters probe (`filterProbeUrl`) is a real URL, `https://host/` on port 443, so a denylisted `example.com:443` matches it; the app's `SiteLocationFiltersCheck.entryMatchesProbe` compares the probe's port the same way.

**Matching.** A token matches when the top-level URL's `hostname` (ASCII) equals a `full` entry, or equals or ends in `.` + a `domain` entry. Filters take the union: in Allowlist mode a URL is on when any typed entry matches or any group contains its host; in Denylist mode it's off on the same condition. A token whose data is missing matches nothing on every surface (Filters, per-site locations, the Firefox bootstrap), so in Allowlist mode those sites aren't spoofed and in Denylist mode they are. Validation keeps every syntactically valid token. Every resolver (`computeEffectiveEnabled`, `resolveSiteSettings`, `matchSiteLocation`, `planBootstrapScripts`) takes an optional lookup defaulting to `NO_SITE_GROUPS`; every production caller passes `currentSiteGroups()` (`tests/unit/background/site-groups-wiring.test.ts` checks this).

**Storage keys** in `storage.local`, next to `settings`:

| Key                | Holds                                                                                                                                                                                                                                        |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `siteGroupData`    | `{ v: 1, groups: { [token]: StoredSiteGroup } }`: `"\n"`-framed `d` (domains) and `f` (fulls), counts, source, release or `fetchedAt`, `lastError`, `missingUpstream`. Only referenced tokens; at most 5,000,000 chars of `d` + `f` in total |
| `siteGroupCatalog` | The last good catalog downloaded from the CDN. The bundled `dist/site-groups/catalog.json` is used when it's newer or this is absent                                                                                                         |
| `siteGroupFull`    | Kept tokens refused for space by the last reconcile (an array of strings); absent when none. Its own key, because the refresh overwrites `siteGroupStatus` whole                                                                             |
| `siteGroupStatus`  | `{ checkedAt, lastError }` of the last refresh                                                                                                                                                                                               |

The background keeps the group data in memory; `loadSettings()` loads it before returning whenever settings reference a token, so resolvers can call `currentSiteGroups()` synchronously. Writes go through the site-group queue. Lock order is site-location queue, then site-group queue, then settings queue, never the reverse.

**Availability.** `siteGroupsAvailable()` (`src/shared/site-groups/availability.ts`) returns `true` on every browser, Safari included, where `proFeaturesBlocked` gates the forms like the rest of Filters (on iOS and macOS). The function stays so tests can mock it: where it's false, the popup hides the three new kinds, the add and save handlers answer `INVALID_PATTERN` for them, no refresh alarm is scheduled and no request is made, while stored or bridged tokens still validate and round-trip. `assets/site-groups/safari-forms.json` must ship exactly while it's true on Safari: the GeoSpoof app offers the forms, and downloads lists from a link, only when its embedded extension contains `site-groups/safari-forms.json` (a Safari suite test pins the rule). Safari works without the app: adds, downloads, refreshes and matching all run in the extension, and the bridge carries only settings.

**Space.** Every path keeps the kept data within `MAX_SITE_GROUP_CHARS`. An add that doesn't fit answers `STORAGE_FULL`; a refresh or repair that doesn't fit keeps a token's old copy, or leaves a new token without data and lists it in `siteGroupFull`. See [Site Groups Data](SITE_GROUPS_DATA.md) for the three steps, which `SiteGroupAdmission` in `geospoof-ios` mirrors case for case.

**Safari spawn.** The top-level Safari block runs `onSafariBackgroundSpawn()` after `adoptPendingSettingsFromApp()` settles or rejects (`.then(spawn, spawn)`). When a token is referenced it creates the refresh alarm and runs one refresh per background lifetime when `safariRefreshDue(checkedAt, now)` (unknown, or at least 7 days old). It never rejects. `onSiteGroupsStartup` is unchanged and doesn't refresh.

**Read as source text by `geospoof-ios`.** Its parity tests read, without compiling: `FETCH_TIMEOUT_MS`, `MAX_LINK_BYTES`, `MAX_SITE_GROUP_CHARS` and `SITE_GROUPS_REFRESH_PERIOD_MINUTES` as `export const NAME = <number>;` in `src/background/site-groups.ts`, `MAX_LIST_ENTRIES` in `src/shared/site-groups/list-formats.ts`, the `FEATURED_SITE_GROUPS` array in `src/shared/site-groups/featured.ts`, the `return true;` in `availability.ts`, and the marker's path. Changing any of them is a two-repo change. `tests/fixtures/site-group-vectors.json` is a cross-language contract: `geospoof-ios:app/GeoSpoofTests/SiteGroupVectorsParityTests.swift` runs its `entries`, `siteLocationEntries`, `lookup` and `listFormats` sections.

### Settings revision

`revision` orders the settings snapshots that reach pages, so a delivery built before a change can't undo that change. It's extension-internal.

- **Issued per save.** Every save runs inside the serialized settings write and stores `max(Date.now(), previous + 1)`. `previous` is the higher of the stored revision and the highest revision this background has read or issued since it started, so two saves in one millisecond, a clock set back, or a background restart still get a higher revision. At `Number.MAX_SAFE_INTEGER` it stops increasing instead of overflowing, and later saves store the same value. Only the save sets it: `updateSettings` and `updateSettingsWith` ignore a `revision` in their updates. Settings stored before the field existed load as revision 0.
- **Carried on every page delivery.** The `UPDATE_SETTINGS` envelope (outside `payload`) and a content script's `GET_SETTINGS` reply carry the revision of the snapshot they were built from. Every push goes through `sendSettingsToTab`, including the injection-check alarm's and the `tabs.onCreated` push.
- **Content script rule.** A content script drops a delivery whose revision is lower than the highest one it has applied. An equal revision applies, because a precision rollover, a navigation or a tab event often re-sends the same settings. A missing or invalid one applies too, and doesn't change the revision the page has recorded. A page that has applied nothing drops nothing. A delivery built from a failed settings read (the defaults, revision 0) is therefore dropped by a page that has applied real settings.
- **Engine-level rule (Chromium).** Before each page delivery, the background records its revision for the tab. A CDP reconcile that read an older revision then sends that tab nothing that would set a different zone, and the delivery waits, at most 1 s, for such commands already in flight. A delivery that stops waiting while one is still in flight goes out with `engineTimezoneSettled: false`, so no frame keeps native `Date`/`Intl` on it. See the State row under Engine-level Spoofing.
- **Cache and bootstrap rule.** The worker-filter cache, the Accept-Language snapshot and the Firefox bootstrap registration skip a snapshot older than the newest one they've taken. A navigation still needs its Accept-Language re-plan, so it uses the newer of the cached snapshot and its own. These marks live in background memory and reset when the background restarts.
- **A failed save restores it.** When the write fails, the object's `revision` goes back to its previous value. A caller that keeps the object (startup does after a failed migration save) therefore never delivers a revision that isn't stored.
- **Never bridged, never sent to pages.** `REGION_UPDATE` doesn't carry it. `lastUpdated` stays the save's `Date.now()`, and it's what the Safari bridge compares. The revision stays in the content script's isolated world: the event detail, the Firefox bootstrap payload and the worker payloads don't include it.

**The one way it can go backwards.** It takes all three of these:

1. The save's previous revision isn't the latest stored one. Either the stored `settings` value was lost or replaced by one without a valid revision (cleared storage, a corrupt value, or a Safari quota retry whose remove succeeded and whose second write failed), or the settings read inside the save's write failed.
2. The background restarted after that revision was stored and hasn't read settings successfully since. The read every background spawn makes in `index.ts` counts, so it must also have failed, or have run before storage lost the value.
3. The clock at that save is at or behind the last revision: it was set back, or more than one save per millisecond was sustained right before the restart.

Pages that applied the old revision then drop deliveries until they reload or navigate (a new content script has applied nothing), or until the clock passes that revision. The caches and the bootstrap aren't affected, because the restart reset them.

**Same-document navigation across an unrelated save.** A History API navigation pushes the new route's Filters and site-location decision, built from settings read at that moment. If a save that doesn't broadcast (favorites, theme, UI language, onboarding, the Safari app's `autoSyncBlocked` or favorites) lands between that read and the read for a `GET_SETTINGS` reply built for the old URL, and the reply arrives first, the route push carries the lower revision and is dropped. The page keeps the previous route's decision until the next push or navigation. This needs path-scoped patterns, an early `replaceState` and an unrelated save in that gap.

### The `Accept-Language` header

With a Reported Language set, the background rewrites `Accept-Language` on the requests a page causes, by the request types each engine lets it name (below), with the value the page's `navigator.languages` comes from (`resolveAcceptLanguageFor`, `src/background/accept-language.ts`):

- **Firefox:** a blocking `webRequest.onBeforeSendHeaders` listener for `http`, `https`, `ws` and `wss` URLs, so WebSocket handshakes carry it as well as navigations, subresources, beacons, `<object>` and `<embed>` documents and CSP reports.
- **Chromium:** a `declarativeNetRequest` session rule naming every resource type Chromium has: `main_frame`, `sub_frame`, `xmlhttprequest`, `script`, `stylesheet`, `image`, `font`, `media`, `websocket`, `other`, `ping` (beacons and `<a ping>`), `csp_report`, `object` (`<object>` and `<embed>`), `webtransport` and `webbundle`. A browser that refuses the rule with the last five types gets it with the first ten from then on.
- **Safari:** the same rule with the first ten types, which every supported Safari takes. WebKit accepts a rule naming a type it doesn't know and then applies it to almost nothing, so a type is added there only once Safari 18 is known to take it.

Measured with `de-DE` as the Reported Language: in Chromium 160, navigations, `fetch`, images, beacons, `<a ping>`, `<object>` and `<embed>` documents, CSP reports and WebSocket handshakes all carried `de-DE`; in Firefox ESR 153, WebSocket handshakes too.

### Per-site locations

Per-site locations (`siteLocations`) give specific sites their own location. They're a second axis next to Site Filters: Filters decide **whether** GeoSpoof is on for a tab, and a matching entry (a `SiteLocation`, "site location" below) decides **which** location it reports there. Neither changes the IP address, which is what most services use for region decisions.

**Stored shape** (`SiteLocation` in `src/shared/types/settings.ts`):

```typescript
{
  id: string,                    // Date.now()-style string, at most 64 chars, unique
  kind: "location",              // reserved discriminator; unknown kinds are dropped
  patterns: string[],            // 1–10 canonical host-only patterns, unique across all entries
  location: { latitude, longitude, accuracy },
  timezone: { identifier, offset, dstOffset }, // resolved at save time; never a fallback
  locationName: LocationName | null,
  label: string | null,          // trimmed, at most 100 chars
  updatedAt: number              // epoch ms
}
```

Caps: `MAX_SITE_LOCATIONS = 50` entries and `MAX_PATTERNS_PER_SITE_LOCATION = 10` patterns per entry. Coordinates and zone are a snapshot, so changing the main location or a favorite never moves a site location, and VPN resync updates only the main location. `validateSiteLocations` repairs rather than rejects: an absent field becomes `[]`, an entry failing any rule is dropped whole, and a pattern already claimed by an earlier entry is dropped from the later one.

**Pattern grammar.** The [Site Filters](SITE_FILTERS.md#per-site-locations) grammar without paths and without a wildcard-only host (`*`, `*://*`, `https://*:8080`). Every accepted pattern is also a valid Filters pattern with the identical canonical form. `tests/fixtures/site-location-vectors.json` pins the accept/reject cases for other implementations. `patterns` may also hold exact, group and link [entry forms](#filter-and-site-location-entry-forms) (`parseSiteLocationEntry`); a token counts as one of the 10.

**Pattern identity.** Uniqueness, within an entry and across entries, compares `siteLocationPatternKey`: the canonical pattern with its literal host converted to its A-label, as the compiler converts it (`hostToASCII`; an IPv4 host stays as is). The canonical form keeps a Unicode host, so `münchen.de` and `xn--mnchen-3ya.de` are stored as different strings, but they match the same pages with the same specificity and have one key. Only one of them can be stored: the save path dedupes them within an entry and answers `PATTERN_IN_USE` across entries, and `validateSiteLocations` keeps the first. A pattern whose host has no A-label form (`xn--zz.com`) never matches a page, so a save rejects it as `INVALID_PATTERN` and the loader drops it. With entry forms, identity is `siteLocationEntryKey` (`src/shared/utils/site-locations.ts`): an exact entry keys as `=` + the key of its typed part, and group and link tokens compare as their canonical strings.

**Resolution order**, per tab, from the tab's top-level URL (`resolveSiteSettings` in `src/shared/utils/site-locations.ts`). For a content script's `GET_SETTINGS`, a top-level document supplies its own URL, so a page Chrome is prerendering is judged as the page it will show (see [GET_SETTINGS](#get_settings)):

1. Master switch off → nothing applies.
2. Restricted or host-less URL → nothing applies.
3. Filters (`computeEffectiveEnabled`) decide whether GeoSpoof is on. Out of scope, no site location applies, so an entry's coordinates never reach a page Filters keep GeoSpoof off.
4. The most specific matching site location decides which location applies. No match keeps the main settings, by reference.
5. Per-page transforms (approximate precision, cadence, Reported Language) run on the result.

**Precedence.** Each entry scores its best matching pattern, in two tiers:

1. **Typed beats group.** Any typed or exact pattern (tier 1) beats any group or link token (tier 0).
2. **Typed patterns** compare the tuple `[labels, hostKind, scheme, port]` left to right: more host labels win; then `hostKind` 2 (exact `=L`) over 1 (`*.L`) over 0 (bare `L` and IPv4); then an explicit `http`/`https` over an unset scheme over `*`; then an explicit port. For `https://www.example.com/` that orders `=www.example.com` > `www.example.com` > `*.example.com` > `https://example.com` > `example.com` > `*://example.com` > `*.com`. Existing orderings are unchanged: `hostKind` was `subdomainsOnly` before exact entries existed.
3. **Tokens** compare by size: the one with fewer usable entries wins (`geosite:youtube` over `geosite:google` over `geosite:geolocation-!cn` on `www.youtube.com`). A token whose data is missing doesn't match.

Ties, which cross-entry uniqueness makes defensive only, go to the higher `updatedAt`, then to the smaller `id` by plain `<`. The result doesn't depend on list order.

**Overlay.** A match replaces exactly `location`, `timezone`, and `locationName`; every other field stays global. Language follows the site location's zone when Reported Language is **Match my location**. Accuracy is resolved when the entry is saved, and approximate precision and cadence then apply to its coordinates as they do to the main location's. The background is the only place this runs, and every consumer (page payloads, the Firefox bootstrap, Firefox workers, Accept-Language, Chromium engine-level spoofing, and the toolbar title) goes through the same resolver, so they resolve a tab the same way, within the limits listed under [Known Limitations](#known-limitations); see Known Limitation #11 for the Accept-Language header. `UpdateSettingsPayload` has no list keys, so neither the list nor any pattern or id ever reaches a page.

**Pro.** On Safari, `proFeaturesBlocked` disables the overlay (`computeEffectiveSiteLocations` returns `[]`), and the popup disables the controls. Firefox and Chromium have no gate. The gate applies when a payload is built, so when step 1c of `adoptPendingSnapshot` adopts a changed `proFeaturesBlocked` it broadcasts (which refreshes Accept-Language too) and re-badges: an open matching page drops its per-site values on a lapse and gets them back on a renewal without a reload, even when the list itself is unchanged.

**Safari app bridge.** The list crosses the bridge as one JSON string, like `favorites`. The extension half ships first and stays inert until the app learns the keys:

- **Extension → app.** `REGION_UPDATE.siteLocations` carries `JSON.stringify(settings.siteLocations)` after every successful save, as the last key. The native handler stores it as `region_siteLocations` verbatim; an older handler drops the unknown key.
- **App → extension.** The app writes `pending_siteLocations`, relayed as `pending.siteLocations`, only once it has read `region_siteLocations` or the user edited the list in the app. Until then it leaves the key unset, because `[]` means "clear the list".
- **Adoption.** Step 9 of `adoptPendingSnapshot` runs after step 8 in its own try/catch. An absent key is a no-op, and invalid JSON or a non-array is ignored, never a wipe. An empty array is adopted as a clear. A bare IANA id in place of a `timezone` object (or an object with non-finite offsets) is repaired with `computeOffsets`. Every zone id is checked against the engine's time-zone data, offsets or not, and an entry whose id the engine can't resolve, or whose zone is marked `fallback`, is dropped. Then every entry is re-validated by `validateSiteLocations`, so invalid entries are dropped. An unchanged list saves nothing; a changed one is saved, broadcast, and badged. The load and write run in the site-location queue. If a save or remove in the extension was written after the snapshot passed its newer-than check, that edit is newer, so the snapshot's list isn't adopted; the edit's own `REGION_UPDATE` carries the list back to the app. Among snapshots that pass the newer-than check, the newest action on an entry wins between the app and the popup, by the snapshot's `updatedAt` against the popup save's arrival time (see `SAVE_SITE_LOCATION`); a save or remove written after the check still wins, as above. Adoptions can overlap (boot, tab switch, navigation, and each Safari `GET_SETTINGS` start one), so the bridge also remembers the newest snapshot with a list that passed its check. An older snapshot that reaches this step after it, for example because it waited on a main-location lookup, doesn't adopt its list, so the newer list stays. The same snapshot adopted twice still applies.
- **Region request (`regionWanted`).** While the app has no current list (no `region_siteLocations` string, or a `region_siteLocationsAt` that's absent or older than `region_updatedAt`), the native handler adds `regionWanted: true` to its `GET_PENDING_SETTINGS` response, often next to `pending: null`. It's a response field, not an App Group key. Only the handler writes it, and only `adoptPendingResponse` reads it; `REGION_WANTED_FIELD` in `app-bridge.ts` holds the literal. The extension reads the flag before the no-snapshot return, then runs adoption and waits for it. If that pass saved nothing (`lastUpdated` unchanged), it sends one `REGION_UPDATE` built from the stored settings. If it saved, the save already pushed. If either settings read throws, it sends nothing, so a storage error can't hand the app the defaults' empty list as Safari's, and a later call that still sees the flag pushes. The push is single-flight: a call that sees the flag while a push is in flight sends nothing, and once the push settles, a call that still sees the flag pushes again. Any value but `true` does nothing. A push that isn't a save carries the stored list. Normally that list is at least as new as the pass's snapshot: the snapshot lost by last-writer-wins, or its list was already stored. The exception is a snapshot whose step 9 deferred to a newer snapshot still in flight (see Adoption). Its pass pushes Safari's list from before both snapshots, and the newer snapshot's save follows with the adopted list. Until that save lands, `region_updatedAt` is newer than the app's `app_siteLocationsEditedAt`, so a `writePending` in that window prunes `pending_siteLocations`, and the app reads the older list as Safari's. The newer pass adopts from the snapshot it already holds, so the app's edit is lost only if the background also stops inside that window. A save in steps 1–8 of any pass opens the same window, because its push carries the list from before step 9. An older handler never sends the field. No settings field or schema version changed, so an upgrade's first boot still doesn't save.
- **Entry forms ride the existing strings.** `=host`, `geosite:` and `list:` entries cross inside the `allowlist`, `denylist` and `siteLocations` JSON strings (`region_*` / `pending_*`); there's no new key. The app's Swift parser accepts and round-trips all three verbatim (since `geospoof-ios` #37; an older app dropped them on its next write, which is why Safari waited for it). The app doesn't resolve URLs: it checks group and link membership only, for its "Not used" marks, and the precedence tiers above are the extension's alone. The adoption path parses with the superset parsers, so a token an app sends is kept, and `repairSiteGroupDataSoon` builds its data afterwards.
- **Swift must preserve unknown fields and kinds verbatim**, so an entry shape or `kind` added later survives an app round trip. The app mirrors `MAX_SITE_LOCATIONS` (50) and `MAX_PATTERNS_PER_SITE_LOCATION` (10), and validates patterns against `tests/fixtures/site-location-vectors.json`. A native conflict check has to compare patterns by the identity above (the literal host's A-label, UTS #46 ToASCII), not by stored string, or it accepts `münchen.de` next to `xn--mnchen-3ya.de` and the extension drops the later one on adoption. The fixture has no alias cases yet.
- **Pro.** The app's UI gate is a convenience; `proFeaturesBlocked` is what enforces it, disabling the overlay for a non-Pro user while the stored list is kept.

### Popup Filters drafts

Unfinished work on the popup's Filters tab survives closing the popup. The popup alone reads and writes it, under one `storage.session` key, `popupFiltersDraft` (`FILTERS_DRAFT_STORAGE_KEY` in `src/popup/drafts.ts`):

```typescript
{
  v: 1,
  key: string,                          // the site the popup opened on ("twitch.tv"), or "options" in the Chromium options tab
  screen: "list" | "perSite" | "editor",
  list?: "allowlist" | "denylist",      // set for screen "list": the list it showed
  listField?: string,                   // the text in the list screen's add field
  editor?: {                            // set for screen "editor"
    origin: "root" | "perSite" | "main",
    entryId: string | null,             // null for a new entry
    entries: string[], pending: string, // the Sites chips and the text still in the Sites input
    chosen: { latitude, longitude, name, locationName?, label? } | null,
    search: string
  }
}
```

**Lifetime.** Every change on a Filters screen writes it. Going back to the Filters root removes it, and so does closing the editor (Cancel, Save, Remove). The browser clears `storage.session` when it quits. A popup opened on another site, a restricted or host-less tab (where nothing is kept), a list draft whose list is no longer the active mode, an editor for an entry that's gone, and the Safari Pro lock each drop it. If the user switches views or opens a Filters screen before the restore's reads resolve, nothing is restored.

**Never shared.** The draft isn't part of `Settings`, never travels in a runtime message, and never crosses the Safari app bridge.

### Location precision and cadence

Every page-bound builder (the per-tab broadcast in `sendSettingsToTab`, the content-script `GET_SETTINGS` reply, `tabs.onCreated`, and the injection-check alarm) is built in one module, `src/background/page-payload.ts`, and gets `location` from one resolver, `resolveCurrentPageLocation` in `src/background/precision-cadence.ts`:

```text
point      = applyPrecisionOffset(anchor, effectivePrecision, periodSeed)
periodSeed = precisionCadence === "never"
           ? precisionSeed
           : derivePeriodSeed(precisionSeed, { cadence, index })
```

`effectivePrecision` is `computeEffectiveLocationPrecision(locationPrecision, proFeaturesBlocked)`, so Exact and the iOS Pro gate return the Anchor under every cadence. Under Never the expression is the pre-cadence one, with no `storage.session` I/O and no alarm. The pure derivation (period seeds, phase, buckets) lives in `src/shared/precision/cadence.ts`.

Period sources:

- **Session**: a random uint32 id in `storage.session` (`cache:precisionCadence:session`), minted the first time it's needed. A failed read uses a per-spawn fallback id and never overwrites the stored one.
- **Hour / day**: the bucket `floor((Date.now() − phase) / P)`, with `P` one hour or one day and a per-install `phase` in `[0, P)` derived from `precisionSeed`. The background holds the current bucket, mirrored in `cache:precisionCadence:bucket` so a service-worker restart keeps it. It advances only in the handler for the one-shot `precision-rollover` alarm, or at a background spawn that finds that alarm more than 2 minutes overdue. When the bucket changes and the point would differ, the handler re-reads settings, broadcasts to every tab, and re-registers the Firefox bootstrap. It then schedules the next boundary, never less than 1 s out.

No session id, phase, or bucket reaches pages, and payload shapes are unchanged. **Every page load** is planned for a later release.

**Safari app bridge.** `precisionCadence` crosses the bridge as its own plain string, never inside `locationPrecision`, whose JSON is unchanged:

- **Extension → app.** `REGION_UPDATE.precisionCadence` carries the stored value after every successful save. The native handler stores it as `region_precisionCadence` verbatim, with no validation or trimming, and leaves the stored value alone when the field is absent or not a string.
- **App → extension.** The app writes `pending_precisionCadence` only once it knows a value, verbatim. The handler relays it as `pending.precisionCadence`.
- **Adoption.** Step 7a of `adoptPendingSnapshot` runs after the `locationPrecision` step, which leaves the cadence alone. It adopts only when the value is a string whose `validatePrecisionCadence` repair differs from the stored value, through `applyPrecisionCadence`, so it has the same side effects as `SET_PRECISION_CADENCE`. An absent key is a no-op, a non-string is ignored, an unknown string (such as `"page"`) repairs to `"never"`, and a failure is logged at WARN while the later steps still run.
- **Only the preference crosses.** The session id, held bucket, phase, and `precisionSeed` never do. A rollover saves nothing, so it sends no `REGION_UPDATE`.
- **Pro.** The app's UI gate is a convenience; `proFeaturesBlocked` is what enforces it, returning the Anchor for a non-Pro user under every cadence.

A widget or Shortcut action restamps the app's snapshot, so the app's last-written cadence can override a newer popup change, as for every bridged setting.

Known limits:

1. **Alarm timing.** Chrome alarms have a 30 s floor and can fire late; alarms missed during sleep fire on wake; a dropped alarm is re-created on the next spawn. Until the rollover runs, every frame keeps the previous point, so a new point arrives at or after its boundary, never before. Where alarms don't fire at all (unverified on iOS Safari), the rollover happens at the first background spawn more than 2 minutes after the boundary.
2. **Rollover race.** A rollover saves nothing, so its push carries the same settings revision as the deliveries before it. A `GET_SETTINGS` reply or push computed just before the advance and delivered after the rollover push still applies, and leaves that frame on the previous point until the next push or a reload. Settings changes don't race this way: a page drops a delivery built from older settings than one it has applied (see [Settings revision](#settings-revision)).
3. **Firefox early values carry no point.** Instant timezone protection seeds the time zone and Reported Language only. `getCurrentPosition` and `watchPosition` wait for the settings, so no early read sees an older point.
4. **Safari `storage.session` lifetime is unverified.** It's expected to survive background unload and clear when Safari quits (on iOS, when iOS terminates Safari). If it behaves differently, that defines what a session is on Safari.
5. **Tabs open across an extension update, reload, or disable/enable** keep their old point until reloaded: their orphaned content scripts get no more pushes. New pages and frames in those tabs use the new session id or the recomputed bucket. Frames created after an update in a tab that was open before it can report times inconsistently until the tab is reloaded.
6. **Degraded `storage.session`.** Failed reads or writes fall back to a per-spawn session id or the clock bucket. They fail toward more draws, never toward the Anchor.
7. **Averaging.** Redrawing around a fixed center lets a site average samples back toward it; the error shrinks roughly as radius ÷ √n.
8. **Cached positions.** A `getCurrentPosition` with `maximumAge` right after a rollover can return the previous point from the page's cache, as a real device would.

## Data Models

### Location

```typescript
{ latitude: number, longitude: number, accuracy: number }
```

### Timezone

```typescript
{ identifier: string, offset: number, dstOffset: number, fallback?: boolean }
// identifier: IANA timezone ID (e.g. "America/Los_Angeles")
// offset: Minutes from UTC (e.g. -480 for PST)
// dstOffset: DST offset in minutes
// fallback: true when estimated from longitude (Etc/GMT±N) rather than a real lookup — never persisted
```

A stored zone the browser's `Intl` doesn't have (stored by another browser version, or dropped from the time zone database since) is replaced, wherever it reaches a page or worker, by the `Etc/GMT` zone nearest its stored offset: whole hours, rounded with `Math.round` (so −3:30 becomes `Etc/GMT+3`), clamped to −12…+14, no DST. That is the fallback used for a location without a known zone. The background decides it once for the page payload, the early seeds, Firefox's URL-worker payloads and Engine-level Spoofing (`src/background/engine-zone.ts`), and the page applies the same rule to settings it receives (`zoneThisEngineHas`). The stored settings and the popup keep the stored zone.

### LocationName

```typescript
{ city: string, country: string, displayName: string }
```

### Favorite

```typescript
{
  id: string,            // timestamp-based unique id
  latitude: number,
  longitude: number,
  city: string,
  country: string,
  displayName: string,   // capped at 100 chars
  label: string | null   // user-defined; overrides city when non-empty
}
```

### GeolocationPosition (W3C)

```typescript
{
  coords: {
    latitude: number, longitude: number, accuracy: number,
    altitude: null, altitudeAccuracy: null, heading: null, speed: null
  },
  timestamp: number
}
```

## External API Integration

### Nominatim Geocoding API (OpenStreetMap)

Base URL: `https://nominatim.openstreetmap.org`
Rate Limit: 1 req/sec | Auth: None | Timeout: 5s | Retry: 3x exponential backoff

- Forward geocoding: `/search?q=...&format=json&limit=5&addressdetails=1`
- Reverse geocoding: `/reverse?lat=...&lon=...&format=json&addressdetails=1`
- Caching: In-memory by rounded coordinates (4 decimal places)
- User-Agent: `GeoSpoof-Extension/1.0`

### Offline Timezone Lookup

Uses `browser-geo-tz` npm package for offline coordinate-to-timezone resolution. No external geocoding API calls needed for timezone lookup — the boundary dataset is fetched as a version-scoped static asset from `cdn.geospoof.com/geo-tz/<version>/` (CloudFront over a private S3 bucket, provisioned by the CDK app in `cdk/`; range-requested). See [TIMEZONE_GEO_DATA.md](TIMEZONE_GEO_DATA.md) for hosting, versioning, and the data-update runbook.

`getTimezoneForCoordinates(lat, lng, ianaHint?)` resolves in priority order: (1) the offline `browser-geo-tz` boundary lookup, (2) the optional `ianaHint` — an IANA identifier from the winning geo service on the VPN-sync path, used when the boundary lookup throws or returns nothing, and (3) the crude longitude estimate (`Etc/GMT±N`) as a last resort. The hint is validated by format and guarded with a `try/catch` around `Intl` (it's external/untrusted). Longitude-estimate fallbacks are never cached or persisted, so a transient CDN failure retries on the next call. See [VPN_SYNC.md](VPN_SYNC.md#timezone-hint-resolution) for details.

### VPN Sync IP Geolocation

VPN Sync detects the public (exit) IP and geolocates it to align the spoofed location with the VPN region. The public IP is resolved via a **failover pool** of HTTP IP-echo endpoints (AWS → Cloudflare → Akamai → ipify, first success wins), and geolocation is resolved via a **parallel race** of geo services (first success wins):

| Geo service                   | URL                                        | Notes                                    |
| ----------------------------- | ------------------------------------------ | ---------------------------------------- |
| GeoJS (primary)               | `https://get.geojs.io/v1/ip/geo/{ip}.json` | CORS-friendly, no key; lat/lng strings   |
| FreeIPAPI (fallback #1)       | `https://free.freeipapi.com/api/json/{ip}` |                                          |
| ReallyFreeGeoIP (fallback #2) | `https://reallyfreegeoip.org/json/{ip}`    |                                          |
| ipinfo.io (fallback #3)       | `https://ipinfo.io/{ip}/json`              | Google Cloud network; `loc` is `lat,lng` |

Timeout: 10s (IP detection), 5s per geo service | Retry: 2x exponential backoff | Results cached in `browser.storage.session` and `browser.storage.local` (30 days). Each endpoint pool has independent per-endpoint rate-limit cooldowns, and the spoofed location auto-resyncs when the exit IP changes.

**See [VPN_SYNC.md](VPN_SYNC.md) for the full auto-resync architecture** — IP detection failover, per-endpoint cooldowns, the shared resync gate (debounce / min-interval / switch-settle / circuit breaker / IP-diff), the proxy-change and activity watchers, engine support, and timezone-hint resolution.

## Known Limitations

1. **Web Workers** — Content scripts cannot directly inject into Worker/SharedWorker/ServiceWorker contexts because they run in separate global scopes. The extension takes different paths for different URL schemes to balance protection coverage with site-breakage risk:
   - **URL-based workers** (`new Worker("/foo.js")`, module workers, SharedWorker with a URL, `navigator.serviceWorker.register(url)`) — the content script announces the URL to the background and passes the original URL through to the real constructor. On Firefox the background's `webRequest.filterResponseData` listener prepends the spoofing payload to the response bytes, but **only for workers whose registrable domain (eTLD+1) matches the tab's page origin**. The filter is attached only to a response Firefox runs as a worker script (a `2xx` with a JavaScript MIME type, its `Content-Type` read as Firefox reads it, the last valid type of the combined value winning), so a worker script Firefox refuses (another type, such as an HTML page) fails with the same `error` event as without the extension, and no other script request gets a filter. Cross-origin workers — such as Cloudflare Turnstile (`challenges.cloudflare.com`), Stripe (`js.stripe.com`), or any other third-party worker loaded from a different domain — are classified as `"pass"` and left completely unmodified. This is an accepted limitation analogous to the cross-origin iframe limitation: the timezone leak in cross-origin workers is not closed by this extension. On Chromium and Safari nothing listens (the API doesn't exist on those engines) and URL-based workers run unpatched on the injection path — a documented engine limit, not a site-breakage path. **On Chromium this is closed for the page's own workers when the user enables the opt-in Engine-level Spoofing mode** (`chrome.debugger` → `Emulation.setTimezoneOverride`), which applies to the workers in the page's process, including module workers, and on Chrome 125+ to the dedicated workers a cross-origin iframe starts, through that iframe's child session. It still misses a worker in a process no session reaches: a service worker or SharedWorker Chrome runs in a process of its own, and, before Chrome 125, the workers of cross-origin iframes. Where Chrome runs two tabs' cross-origin iframes in one process, their workers get the zone set first (see [Engine-level Spoofing (Chromium)](#engine-level-spoofing-chromium)); Safari has no equivalent.

   - **Inline workers** (`new Worker(URL.createObjectURL(new Blob([...])))` or `new Worker("data:application/javascript,...")`) — covered on every engine, with the exceptions below. The numbers come from a test page that creates about 30 workers in its first script, in headless Chrome 156, Playwright's WebKit 27.2, and headless Firefox 159; a single worker on an idle page waits less. Safari: not measured.
     - **Created after GeoSpoof's settings reach the page:** the payload is prepended at construction. A `blob:` worker runs from a new `blob:` URL. A classic `data:` worker is converted to a `blob:` URL, so on a page whose CSP allows `data:` workers but not `blob:` ones it fails to start; the same goes for a nested classic `data:` worker inside a patched worker that runs from a `blob:` URL. A `data:` module worker stays on `data:` (below).
     - **Created before the settings arrive** (the page's first scripts on every engine; the settings arrived 8–40 ms after the test page's first script started in Chrome and 10–51 ms after it in Firefox, and the window can be longer on Safari, where the settings first wait for a round trip to the GeoSpoof app; not measured): a dedicated worker is held. The page gets a real `Worker` running a small GeoSpoof relay with the same URL scheme it used, and the page's code starts in a nested worker, with the payload, once the settings arrive. A `data:` worker that a held `data:` worker creates stays on `data:`. This happens on every site, including sites where GeoSpoof turns out to be off or excluded by Filters, because the page learns that only when the settings arrive. On Firefox they start through a queue (see "Firefox starts at most 8 held workers at once" below). On pages an early seed reaches with a timezone or locale (Firefox and Chromium, see [Opaque frames and early seeds](#opaque-frames-and-early-seeds); or Firefox's Instant timezone protection), early workers are patched directly and nothing is held; pages left unseeded (see #3 and #10) hold them as described here. Costs:
       - **Start:** the code starts later by the settings wait plus one extra worker start. A held worker first answered 29–54 ms later than an unpatched worker created at the same moment in Chrome (97 ms on a page with a report-only Trusted Types policy), 15–29 ms later in WebKit, and 13–64 ms later in Firefox.
       - **Messages:** every message passes through the relay, one more copy plus a walk of the message for transferable objects. Mean round trip after startup, held vs not held: a small object 0.024–0.058 vs 0.011–0.012 ms in Chrome, 0.050–0.062 vs 0.036–0.043 ms in WebKit, 0.023–0.063 vs 0.012–0.022 ms in Firefox; a 10,000-element array 1.24–1.34 vs 0.30–0.31 ms in Chrome, 2.18–2.37 vs 0.44–0.47 ms in WebKit, 0.92–1.19 vs 0.42–0.55 ms in Firefox. WebKit copies a sparse array in time proportional to its length, and the relay copies it a second time: a message holding `a[50_000_000]` took 513–573 ms held vs 283–319 ms not held there (0.2 ms or less either way in Chrome and Firefox).
       - **Threads:** one extra thread per held worker.
     - **How a held worker differs from a native one:** a `blob:` worker reports a different `blob:` URL as `self.location.href`, also when it starts without the payload; a patched `data:` worker, and a `data:` worker it creates, run from a `data:` URL that contains GeoSpoof's code, and its error messages and stack traces name that URL. With the Tokyo payload, a thrown error's `ErrorEvent.filename` was about 145,000 characters where a native `data:` worker reports the page's 521-character URL, and a four-frame `error.stack` was about 580,000 characters in Chrome and Firefox, which repeat the URL in every frame (4,155 in WebKit, which doesn't; about 2,100–2,200 natively). A script that fails to load (or, in WebKit and Firefox, to parse) reaches `onerror` as an `ErrorEvent` instead of a plain `Event`; `messageerror` isn't passed on. On a page that reports Trusted Types violations in report-only mode, the violation samples for held workers name GeoSpoof's relay URL instead of the page's own, and each held worker adds one report from the relay's own realm (its `new Worker` for the page's code), which reaches the site's report endpoint without a page event; measured in Chrome and Firefox, while WebKit sent no reports from worker realms.
     - **A wrapped worker's own URL:** every `blob:` worker GeoSpoof wraps, held or not, reports a `blob:` URL GeoSpoof made as `self.location.href`, not the URL the page passed. GeoSpoof releases that URL when the page calls `terminate()` on the worker, which frees the copy of the payload and the page's source behind it. From then on, a new worker started from that URL gets an `error` event, where natively it would start from the page's own URL until the page revoked it; workers started while the worker runs aren't affected. Measured in Chromium and Firefox. This is kept on purpose: the composed URL can't share the page URL's lifetime for every source (a `data:` URL, or a `blob:` URL made in a worker), and keeping each one until the page revokes its own would hold one copy per worker on pages that never revoke, the growth #349 removed.
     - **Firefox starts at most 8 held workers at once.** A held worker's code runs in a nested worker inside the relay, and Firefox 159 sometimes never starts a nested worker when dozens start at once, with no error event. This happens without GeoSpoof too: 3 of 750 nested workers never started with 30 starting at once, none of 250 with 10. So on Firefox the relays start their nested workers through a queue, in creation order: at most 8 of a document's starts are in progress at once, and the next one begins when a relay reports that its worker started or failed (a worker without the payload, on a page GeoSpoof is off for, frees its place 100 ms after its start or at its first message, whichever is first). With the queue, all 2,400 held workers started on the 30-worker test page in Firefox 162 (20 loads each of `blob:` and `data:` workers with the payload and of `blob:` workers without it, plus 20 more at low load), and the last of the 30 answered 75–88 ms after the page's first script, against 48–120 ms for the first 8 held and 22 unpatched workers before the queue. Chrome and WebKit showed no such failure and start every held worker at once.
     - **A `blob:` URL made inside a worker** and handed to the page, or to that worker's own parent worker: the page (or the parent) starts a worker from it with the payload without reading it, classic or module, and a worklet module too, for as long as the URL lives natively: until it is revoked in the page, a frame or a dedicated worker GeoSpoof starts, or the worker that made it closes itself or is terminated. Any other `blob:` URL GeoSpoof didn't track is read with a synchronous request before the worker starts, for classic and module workers and for worklet modules alike. The Blob's type is taken from that request as the browser serves it, so a module of a JavaScript MIME type is patched in Firefox too. Where the policy of the page, or of the worker starting it (a `blob:` or `data:` worker inherits the page's), refuses that read, with a `connect-src` that doesn't list `blob:` or `Permissions-Policy: sync-xhr=()`, the worker keeps the real zone, and Firefox may report the refused read as a Content Security Policy violation the page didn't cause (a `securitypolicyviolation` event and a report to the site's report endpoint). No API tells a page script whether a policy forbids the read without making it, and a violation can't be withdrawn once it's reported.
     - **Pages that enforce Trusted Types** (`require-trusted-types-for 'script'`), **and pages that run a Trusted Types default policy under a report-only one**: inline `blob:` and `data:` workers, classic or module, can keep the real zone whenever they're started. Such a page can refuse the plain-string URL GeoSpoof composes, and the refusal is reported to the page as a violation it didn't cause. Where the page passed a `TrustedScriptURL` of its own, or a string its default policy accepts (GeoSpoof asks the policy for that string with the arguments the browser passes, and starts the URL the policy answers with), GeoSpoof then passes the composed URL through a Trusted Types policy it makes with a random name, tried once per page (and once per worker, inside a worker). A worker URL that is the document's base URL itself, or only a fragment of it (`""`, `"#x"`), is handed to the browser as the string GeoSpoof resolved, also when the page passed a `TrustedScriptURL`: on such a page the default policy sees that string, and without one the constructor throws, where a native constructor would try to load the base URL as the worker's script (usually the document itself, which doesn't load as one).
     - **Keep the real zone when created before the settings arrive:** workers on pages that use Trusted Types (a default policy, or a `TrustedScriptURL` passed to the constructor); workers on cross-origin-isolated pages, where a held worker could hang a page that waits for it on shared memory; inline `SharedWorker`s; workers started through a same-origin iframe's own `Worker` constructor; `blob:` URLs minted before GeoSpoof's script ran or in another realm, on a page whose `connect-src` doesn't list `blob:` (elsewhere they're read as described under "A `blob:` URL made inside a worker"). These aren't held. One more case is held and then starts without the payload: every early worker once the settings are more than 3 seconds late, which can also happen when the page keeps its main thread busy that long (workers created after that aren't held). Inline module workers and module `SharedWorker`s (`blob:` and `data:`) get the payload once the zone or language is known (an early seed, or the settings), prepended to their source in a new URL of the same scheme; modules they import statically run before it. Only a module whose Blob type or `data:` MIME type is a JavaScript MIME type is patched: browsers refuse any other type for a module, so the module is left for the browser to refuse. A patched module worker carries the same wrapper a classic one does, so the workers it starts are patched too, and a module worker started inside a patched worker gets the payload the same way (a `blob:` URL, read when that worker didn't make it, or a `data:` URL). Chromium refuses worker URLs longer than about 2 MiB, so there a `data:` worker, classic or module, whose URL with GeoSpoof's code would pass 2,000,000 characters starts from a `blob:` URL with the payload instead, held or not, and so does one that a patched `data:` worker starts. Firefox 162 and WebKit started 40,000,000-character `data:` workers, so there such a worker stays on `data:`. This holds on Safari as well (measured in WebKit: `blob:` and `data:` module workers, one importing an absolute-URL module, and `blob:` and `data:` module `SharedWorker`s started and read the spoofed zone). A patched inline `SharedWorker` that GeoSpoof starts from a new `blob:` URL (any classic one, and a `blob:` module one) is a new worker on each construction, where two native constructions with the same URL and name connect to one worker; a patched `data:` module `SharedWorker` keeps that behaviour while the settings are unchanged. One created before then isn't held and starts without the payload.
     - **Trusted Types and `worker-src` reports point at the extension.** On a page that reports Trusted Types violations, Chrome attributes the violation for each inline worker GeoSpoof wraps to `chrome-extension` with a line in GeoSpoof's script, because the wrapper makes the call. Firefox 159 reports `<anonymous code>` with a line and column in GeoSpoof's script, where a page without the extension reports its own URL. Both have been true since inline workers were first wrapped, and aren't specific to held workers. It applies to the page's own violations too: `new Worker("a string")` on an enforcing page is reported against the extension's frame and never reaches the page's reporting. In Chromium the same holds for a `worker-src` Content Security Policy violation the page's own worker causes: a page whose policy refuses `new Worker(url)` gets no `securitypolicyviolation` event for it. Safari wasn't checked.
     - **Workers started from a same-origin iframe's own constructor** (`new iframe.contentWindow.Worker(…)`) get the payload like a top-window worker once the settings have arrived; they aren't held before that (below). Until December 2026 they always kept the real zone (finding F8 of the real-browser suite, Chromium 159; Firefox and Safari weren't checked either way).
     - The relay needs nested dedicated workers (Chrome 69+, Safari 15.5+, Firefox), which every engine the extension's page script runs on has.

   Rewriting URL-based workers to blob URLs is deliberately avoided because blob wrapping fails on strict-CSP origins (breaking the site's worker entirely), shifts `self.location` which breaks relative `fetch`/`import` calls inside the worker, and can't preserve module-worker `import` resolution. The `filterResponseData` path has cleaner failure modes: on the rare site that ships Subresource Integrity on worker scripts, the browser rejects the modified bytes, our `onerror` handler disconnects, the original response serves unmodified, and the site keeps working (with no protection on that origin).

   Where the payload does reach a worker (blob/data/nested on every engine; URL-based/module/service on Firefox), it provides full main-realm parity and native-indistinguishable overrides — see [Worker-scope overrides](#worker-scope-overrides-spoof_core). Every override matches native method shape (no own `prototype`, no `[[Construct]]`, correct `name` / `length` / `[native code]` toString), the `Date` and `Intl.DateTimeFormat` constructors are `new.target`-aware, and CreepJS's `code:` worker-fingerprint hash is closed on Firefox: the payload derives the engine-specific `"[native code]"` surround format at runtime and matches Firefox's multi-line shape, so spoofed `Intl.DateTimeFormat`, `Date` constructor + prototype methods, `Worker`, and `importScripts` all pass the native-shape check. One difference stays in every engine: an error thrown through one of these overrides inside a worker (a `Worker` URL whose `toString` throws, say) has GeoSpoof's frame in its stack, at a line of the worker's composed script. In the page, Chromium's stack for a URL that a `Worker`, `SharedWorker` or `addModule` call fails to convert matches the native one (Firefox: see Known Limitation 18).

2. **XSLT/EXSLT datetime (Firefox only).** The engine's XSLT processor computes EXSLT's `date:date-time()` in C++, in the system zone, below every Date/Intl/Temporal override, and a stylesheet can take the value apart (`substring`, `translate`) or put it in an attribute or a comment, so a transform's result can't be repaired afterwards. So for `XSLTProcessor` the stylesheet itself asks for the spoofed time (`src/content/injected/xslt-overrides.ts`, `src/shared/xslt-date-rewrite.ts`). While spoofing is on, `importStylesheet` gives the page's processor a copy of a stylesheet that calls `date:date-time()`, in which each call reads a global parameter of GeoSpoof's (random name) holding the current instant in the spoofed zone, written as Firefox writes it; the parameter is set for each `transformToFragment` / `transformToDocument` and removed afterwards. Stylesheets it imports or includes from `blob:` or `data:` URLs, at any depth, are read when the stylesheet is imported, decoded in every way the engine could decode them (by a byte order mark, by an XML declaration of any length, and as UTF-8, with every encoding label the engine accepts), and rewritten the same way at a URL of the same scheme, keeping the fragment that names an embedded stylesheet. The page's processor runs every transform itself, so a transform gives what the browser gives in the spoofed zone, errors included, and the stylesheet is compiled, and its imports loaded, as often as natively; when the page changes its stylesheet, the copy is made again before the next transform, as the engine recompiles. Stylesheets without the call are imported as they are. Stylesheets Firefox fetches itself over http(s), for an `<?xml-stylesheet?>` processing instruction or an `xsl:import` / `xsl:include`, are read in the background as they arrive (`webRequest.filterResponseData`, `src/background/xslt-request-filter.ts`), decoded in every way the engine could decode them (the same, plus every charset the response's type names, the engine's own first), parsed as the engine parses them, and, where they, a stylesheet embedded in them, or a stylesheet they import from a `data:` URL call the function, served rewritten with the current instant in the zone of the page that asked for them; a stylesheet without the call and a page GeoSpoof is off for get the response as it arrived. The iframe patcher installs the same wrap on each same-origin iframe realm's `XSLTProcessor`. Edges: cross-origin iframes can't be reached (see #4). Chromium has no `XSLTProcessor` and WebKit has no EXSLT dates.

3. **Extension initialization race** — Browser extensions install overrides at `document_start`, but spoofing settings arrive asynchronously (typically 50-250ms on cold page loads), so a script that reads the zone synchronously in `<head>` used to learn the real one. **The early seeds close this for the time zone, the Reported Language and WebRTC Protection** wherever a seed applies (see [Opaque frames and early seeds](#opaque-frames-and-early-seeds)): with Filters on every site and no per-site location, every http(s) page and frame; otherwise top frames and same-origin opaque frames. These still read the real values first:
   - Pages covered only by a site group or a list from a link, by a pattern with a path or port, or by a typed site-location pattern another one overlaps (the cases in #10), and, with Filters or per-site locations, the subframes listed in #4.
   - Pages whose Reported Language is a tag typed by hand outside the generated list: they get no seed at all, so their zone and language arrive together.
   - The first page load after a browser restart, until the background has started, when the browser hasn't kept the registrations. Measured only for an unpacked extension loaded from the command line (Chromium 160), whose first load after each relaunch was unseeded. A store-installed extension's registrations persist across sessions (`persistAcrossSessions`), which wasn't measured. A temporary Firefox install doesn't survive a restart, so Firefox wasn't measured. Still to measure, alongside Safari: a Chromium profile with the extension added through chrome://extensions ▸ Load unpacked (which the profile keeps), relaunched without `--load-extension`, and an installed Firefox build. A missing registration means no seed, never a wrong one.
   - **Just after an extension update on Chromium.** Chrome drops registered scripts on update, and the new background registers them again a moment later. In a tab that was already open, 5 of 12 `data:` frames made in the first ~0.6 s after an update read the real zone while the top read the spoofed one (Chromium 160 and Chrome 158; Firefox 0 of 12; issue #295 verification, P6). Only the new version's background can restore them, so there's no cheap fix.
   - **Tabs already open at a first install on Chromium.** Chrome runs no manifest content script in them, so their top page keeps the real zone while `data:` frames they create afterwards get the spoofed one: two zones in one tab, 8 of 8 (Chromium and Chrome; P7). Reloading the tab ends it.
   - Geolocation, which stays asynchronous: calls made before the settings arrive wait for them. Dedicated inline workers created in the window are held until the settings arrive (see #1).
   - On Safari, the first page loaded after a change made in the GeoSpoof app gets the previous values in its first script (see [Opaque frames and early seeds](#opaque-frames-and-early-seeds)).

   **On Chromium, the opt-in Engine-level Spoofing mode** also sets the zone in a tab it already holds, where a page with the same zone as the page before it runs its first script with that zone (see [Engine-level Spoofing (Chromium)](#engine-level-spoofing-chromium); #15 is the cross-site case). Firefox's Instant timezone protection (#10) inlines the location too and can carry a site-group gate, so it seeds some pages the static seeds can't. Every content-script spoofer stays detectable in principle (#5, #6).

4. **Cross-origin and opaque iframes** — `SecurityError` prevents any access from the content script to cross-origin iframes, so `patchIframeWindow` silently skips them. The injected script runs in every frame context itself, including cross-origin ones and, since `match_origin_as_fallback`, opaque ones: `data:`, sandboxed, `<object>` and `<embed>`, and `blob:` frames, which used to report the real zone because no GeoSpoof code ran there. Worker patching, iframe patching, and DOM insertion wrapping are skipped in cross-origin frame contexts to avoid interfering with third-party scripts (e.g. Cloudflare Turnstile, which still produced its token on both engines in testing) that perform self-integrity checks and break when their execution environment is modified; worker patching is installed in an opaque document the page made itself: `data:`, `srcdoc` and `blob:` documents, `about:blank` with an opaque origin (one a `data:` frame wrote into), and a page of the top's own origin the browser sandboxed (CSP `sandbox`). Until the issue #295 verification (P8) the last three kept the real zone in their workers. With default settings the early seeds give cross-origin and opaque frames the spoofed zone from their first script (see [Opaque frames and early seeds](#opaque-frames-and-early-seeds)), including an `about:blank` frame that an opaque or cross-origin frame creates and writes into (for example a `data:` frame that appends an iframe and calls `document.write` on it). What remains:
   - Workers started inside a third-party http frame, or inside an opaque frame such a frame creates, keep the real zone.
   - With Filters in Allowlist or Denylist mode, or with per-site locations, these subframes aren't seeded, so their first script reads the real zone and later reads the page's zone: cross-origin and same-origin http subframes, an opaque frame another site's frame creates, and an opaque frame nested inside another opaque frame. The nested case can't be told apart from an opaque frame that a sandboxed third-party frame created, whose seed would be the third party's. One case can still get a wrong seed and is accepted: a third-party frame that navigates itself to a `data:` URL is matched as the third party, while its `ancestorOrigins` show only the top page.
   - A cross-origin http frame without `allow="geolocation"` gets the spoofed position on Firefox, where natively it would be refused. Chromium, and opaque frames on both engines, answer as the browser does (see [Geolocation](#geolocation-geolocationprototype)).
   - Timing side-channels can reveal discrepancies between the parent's view and a frame's.
   - A same-origin page can read a frame or window it navigates for a moment before GeoSpoof's scripts start in the new document, and that moment can last while the new document loads.
   - A frame whose address is set before it's added to the page can be read by the page's own code during that same insertion, before GeoSpoof reaches it.
   - Where no early seed applies and the frame can't start with its parent's settings (Firefox, a cross-origin frame), page code that runs while a frame or pop-up is being created, and the first scripts of a new document, can read your real values until its settings arrive. On Firefox 140, and possibly versions before 153, page code that runs while a frame is being added can read that frame before GeoSpoof reaches it.
   - On Safari before 26, and rarely on other browsers, a frame inside a shadow root can run page code before GeoSpoof reaches it.
   - Some same-origin frames' functions can show their source to the parent's `Function.prototype.toString`.
   - On Safari before 18.4, which has no `match_origin_as_fallback`, GeoSpoof's own scripts don't run in `srcdoc` frames or in a frame sent to a new `about:` page, so scripts there read your real values. On every Safari version they don't run in a pop-up sent to an `about:` page either.

   With Engine-level Spoofing on (Chrome 125+), a cross-origin iframe in its own process gets a child debugger session that sets the page's zone in its process as soon as it attaches, so the workers it starts, including ones its first script starts, and its later reads report the page's zone. Without an early seed its first `<head>` script can run before that and read the real zone: in Chrome 156, over two runs, it did in 44 of 60 reloads on the `tabs.onUpdated` path and 32 of 60 with `webNavigation` (the rate varies from run to run), while a URL worker and a blob worker started by that same script read the page's zone in all 120 loads. Its `Date`/`Intl` report the page's zone once its settings arrive through the injected timezone, as with the mode off. Where the session can't set the zone, its workers keep the zone its process has: the real zone before Chrome 125, or another tab's zone when Chrome runs both tabs' iframes in one process and that tab's override came first (#1, #3).

   **The written `about:blank` frame, before the issue #295 follow-up.** In its initial `about:blank` the browser runs every `document_start` script synchronously inside the creating script's `append`, and the seed files then read their name from the channel comment. Firefox removed the comment early there (its initial `about:blank` reads `readyState` `"complete"`), so the frame got no seed and its first script read the real zone (since #327). Chromium kept it until a microtask, so the creating script could read GeoSpoof's comment as soon as `append` returned, with protection on or off. Keeping the comment until the task ended (tried first) brought the seed back on Firefox but showed the comment there too. Now the seed files run in the content script's isolated world and take the name from it, and the second script removes the comment as soon as it has the names. Measured with `t-observe` (3 runs each on Firefox 162, Nightly 164 and Chromium 160, protection on and off): the first read is spoofed with protection on, and the comment count, the frame's DOM, the mutation records a `MutationObserver` on the frame sees, and the frame's window properties match a browser without the extension. Inserting such a frame costs about 3 ms with GeoSpoof against 0.3 to 0.9 ms without, before and after the change (`t-timing2`, mean of 300 insertions, 3 rounds). On Firefox with protection on, applying the seed adds about 0.4 ms (3.5 to 3.9 ms against 2.9 to 3.6 ms); with protection off, and on Chromium, the times are unchanged.

5. **Timing channels** — A content-script spoofer returns fake positions via `setTimeout` on the JavaScript event loop. Real GPS/Wi-Fi/cell-tower lookups go through browser-internal threads with wider, heavier-tailed latency distributions. A detector with enough samples can fingerprint the artificial bounds (10-50ms floor). Additionally, native `maximumAge` caching serves positions sub-millisecond, while a `setTimeout`-based spoofer cannot emit below its configured delay. Only a browser-native implementation can match real hardware timing signatures.

6. **SharedArrayBuffer timing** — High-resolution timing can fingerprint override execution patterns. Unfixable at the content-script level.

7. **IP geolocation** — Extension does not mask IP address. Fingerprinting scripts cross-check public IP country/region against browser-reported geolocation. Closing this gap requires routing traffic through a VPN exit in the spoofed region (hence the VPN Sync feature).

8. **WebRTC IP leaks** — Without `browser.privacy.network.webRTCIPHandlingPolicy` set to `disable_non_proxied_udp`, WebRTC ICE gathering can expose the real public IP via server-reflexive (srflx) candidates, even when geolocation is spoofed. On Firefox this only holds when behind a proxy/VPN; on Chromium it's strict. Safari doesn't expose `browser.privacy`.

9. **Precision cadence timing** — Under Every hour and Every day the reported point moves while pages are open, at an install-specific time that can be late (alarm scheduling, sleep) but never early, and redrawing gives a site more samples to average. See [Location precision and cadence](#location-precision-and-cadence) for these and the other cadence limits.

10. **Instant timezone protection (the early seeds) doesn't cover every page.** It's on by default (`earlyProtection`; Firefox's popup has the switch, `SET_EARLY_PROTECTION`). The background registers the files described in [Opaque frames and early seeds](#opaque-frames-and-early-seeds). It follows one rule, _a seed may be absent but must never be wrong_ (`planBootstrapScripts` in `src/background/bootstrap-register.ts`). Wherever match patterns can't say exactly which pages a value belongs to, nothing is registered for them, and those pages get the value from the async path a few milliseconds later, inside the window in #3. In practice:
    - With any site location, or with Filters in Allowlist or Denylist mode, only top frames are seeded, never subframes, because content scripts match each frame's own URL while the decision follows the top-level page.
    - A site-location pattern with a port (`example.com:8080`) gets no early value, and its host is left unseeded on every port.
    - A denylist entry leaves its whole host unseeded on every scheme, port, and path; a denylisted `*` turns the bootstrap off entirely.
    - In Allowlist mode, entries with a path or port seed nothing, and a site location only gets a value where a path-free, port-free allowlist entry covers all of it.
    - A `*.example.com` site location leaves the apex `example.com` unseeded unless another pattern covers it, and where two site locations' hosts overlap, the broader one doesn't seed the narrower one's host.
    - With no main location, only site-location pages are seeded.
    - Exact entries (`=host`) seed that host only. On Firefox, site groups and lists from a link become one match pattern per entry: allowed groups are matched by a separate `gs-tz-bootstrap-groups` script, and denied groups and site locations' groups are excluded. Chromium registers no group patterns, so a script that would need them isn't registered there.
    - Per-site-location scripts never carry group data: a site location seeds only its typed patterns, and a group-only site location gets no early value. In Denylist mode, a typed site-location pattern whose host a deny group might touch is excluded.
    - A token with no data matches nothing here either, as everywhere else.
    - Group patterns cost memory in every page process (about 0.5 KB each in Firefox 162). The popup says so above 30,000. A script that would take the total past 500,000 (`MAX_GROUP_PATTERNS`, the largest size tested) isn't registered, and the popup says that instead.
    - A zone with no packaged file seeds nothing, and a typed Reported Language with no file is left to the async path.
    - Before a settings change is stored, and before site-group data is stored that changes what a referenced token matches (a weekly update, the rebuild after an extension update ships a newer catalog, data built for a token another entry already uses), the registered seeds are removed and then registered again once it's stored, so a page that loads in between gets no seed rather than one for pages the old settings covered. A change that only swaps the files (a new zone, Reported Language or WebRTC flag) keeps the registrations and replaces their files after the write, so a page in between gets the previous values. If storing fails, the seeds for the settings still stored are registered again. If registering fails, no seeds remain until the next settings change or browser restart. GeoSpoof waits at most a second for the browser to remove them; if `scripting` doesn't answer by then, the change is stored anyway and the old seeds can stay until the call returns.
    - An extension update clears the registrations; the background registers them again when it starts, so pages that load before then get no early value.

    Safari registers the same seeds (see [Opaque frames and early seeds](#opaque-frames-and-early-seeds)).

11. **Per-site locations: the Accept-Language header (Chromium, Safari).** On Chromium, with Filters set to every site, the main location's header stays a global `declarativeNetRequest` rule, so new tabs and sites without a site location are covered from their first request. Tabs on a site location whose language differs get a higher-priority per-tab session rule, refreshed when a tab starts navigating, so only a navigation into or out of such a site can send its first request with the previous site's value. In Allowlist or Denylist mode every tab's header comes from per-tab rules, as it did before site locations, so a new tab's first request can go out unmodified, and a request with no tab (a service worker's or SharedWorker's own) matches no per-tab rule. On Safari, with Filters set to every site, the header stays the main location's on every site, including site-location sites, because MDN's compatibility data lists no per-tab rule condition for Safari and its handling of overlapping rule priorities isn't confirmed. So on a site-location site in Match mode, the header and `navigator.languages` can name different languages. Firefox sets the header per request and has no such race. It judges a request with no tab by the page Firefox reports for it (the top of `frameAncestors`, else the requesting document or origin); without `frameAncestors` a site location applies only where the worker's own code gets it, so the header and the worker's `navigator.languages` agree.

12. **Per-site locations: embedded content follows the page it's in.** Every frame and worker in a tab gets the top-level page's decision. A Twitch player embedded on another site gets that site's location, not Twitch's, and a page embedded inside `twitch.tv` gets Twitch's. A SharedWorker isn't tied to a tab, so on Firefox it resolves through the request's `frameAncestors` to the top-level page of the frame that started it. In a real-browser check, Firefox 159 reported neither a tab nor `frameAncestors` for a SharedWorker script, whether the page or an embedded frame started it. Then GeoSpoof can't see the worker's top-level page and judges the worker by the document that started it. Filters follow that document's URL, so a worker that an embedded frame starts can be spoofed on a page Filters exclude, or left unspoofed, with the real time zone, on a page they include. A site location applies only when Firefox marks the request as not third-party, the background has read the open tabs since it started, a tab on the same site is open, and every open tab on that site resolves to the same site location as that document. Otherwise the worker gets the main location, if you've set one, and never another page's site location. So a SharedWorker that a page with a site location starts keeps it, but one that a cross-site frame starts gets the main location while the frame reports the page's site location, and so do SharedWorkers on a site whose open tabs have different site locations. Since a SharedWorker can be shared across tabs, it keeps the values of the page that started it.

13. **Per-site locations: some open pages keep old values until reloaded.** A change is pushed to open tabs right away, as for any settings change. A page in the back/forward cache can't receive that push, so when it's restored it asks for current settings and picks up changes made while it was cached. A worker that's already running keeps the values it started with. A value changing under a live page is also a visible discontinuity, so the popup suggests reloading after each change.

14. **Per-site locations: prerendered pages (Chrome).** Chrome can prerender a page (speculation rules, the omnibox) inside the tab the user is still looking at, so `tab.url` is the page being left. The prerendered page itself is judged by its own URL, for Filters and per-site locations alike (see [GET_SETTINGS](#get_settings)). A same-origin subframe that starts with the prerendered page's own settings (see [Settings delivery](#get_settings), adoption) keeps them until the page is shown. Other subframes can't be judged by it: a message sender names no parent document, and finding one needs the optional `webNavigation` permission. So until the page is shown, those subframes follow the page being left for Filters and get the main location, if you've set one, but never a per-site location: the page being left's per-site location may belong to a different site than the prerendered page. When it's shown, every frame asks for its settings again (`prerenderingchange`) and catches up. Engine-level Spoofing's debugger session is attached to the tab, not the prerendered page, so that page keeps the injected timezone until it's shown and the session takes over. From a tab that session already holds, Chrome 156 didn't prerender at all: the speculation rule's page loaded normally when the link was followed, as it does with DevTools attached. The `Accept-Language` header can't follow the prerendered page: header rules are per tab, so its requests carry the visible page's value until it's shown. Measured in Chrome 156 under Match mode, prerendering a Paris site from a Tokyo site sent `ja-JP` (with `Sec-Purpose: prefetch;prerender`) while the page reported `fr-FR`.

15. **Per-site locations: Engine-level Spoofing right after a cross-site navigation (Chrome).** The debugger override follows the tab's top-level page: it's switched when a navigation starts (`onBeforeNavigate`, or the `tabs.onUpdated` fallback) and applied again when it commits. In Chrome 156 an override sent while a cross-site navigation is under way doesn't reach the new document before that document's first scripts run, so they see the zone the tab had before: after moving from a site with a per-site location (Tokyo) to one without (Los Angeles) in the same tab, the second site's first `<head>` script read `Asia/Tokyo`. The page's own `Date`/`Intl` report its zone once its settings arrive (the injected fallback, see [Engine-level Spoofing (Chromium)](#engine-level-spoofing-chromium)), and its workers and later reads follow the override applied at commit. Measured against a local server on both attach paths: 40 of 40 same-tab cross-site navigations at 0 ms and at 50 ms server delay (median navigation 29 ms and 76 ms), and the same with a 1 s delay, after a cross-site redirect, and on a navigation a service worker answers. Holding each document response until the zone was set (CDP `Fetch` at the response stage) was tried and rejected: the override didn't land while the response was held, so every navigation waited out the 1 s safety timeout (median 1.1–1.2 s instead of 29 ms) and all 40 still leaked. Navigations that keep the zone, such as a reload or moving between two pages with the same location, aren't affected.

16. **Site groups decide per tab, not per request.** Proxy tools apply a geosite list to each connection. GeoSpoof applies it once, to the tab's top-level `hostname`, and every frame, worker and request in the tab follows that decision (as in #12). So a `geosite:google` entry doesn't change what a Google iframe on another site gets, and a group can't scope by path, port or scheme. Groups also match exactly what the converted lists hold: upstream `regexp:` and `keyword:` rules are skipped and counted, never run, and a list's entries are only as current as the last good download (weekly, from the CDN or the link's host).

17. **AudioWorklets and other worklets.** `Worklet.prototype.addModule` is wrapped: a `blob:` or `data:` module is replaced by one of the same scheme that first imports a payload module, so the payload runs before the page's module and the modules it imports (issue #295 verification, P4; `src/content/injected/worklet-patching.ts`). As for module workers, only a module with a JavaScript MIME type is replaced, and the composed `blob:` keeps the page's Blob type: a module of type `""` or `text/plain` fails to load as it does without the extension (Chromium 160, Firefox 162 and Nightly 164, and WebKit, the engine Safari uses). Called before the zone is known, `addModule` waits for the settings, and after the settings timeout it loads the page's module unpatched. Not covered: worklet modules from http(s) URLs (no engine lets an extension reach them; Firefox's response filter covers workers, not worklets), `blob:` URLs minted before GeoSpoof's script ran or in another realm on a page whose `connect-src` doesn't list `blob:` (elsewhere they're read, as for workers), and worklets in third-party frames. This holds on Safari as well (measured in WebKit: `blob:` and `data:` AudioWorklet modules, with and without an import, read the spoofed zone in the top window, and so does a `data:` module in a same-origin frame).

18. **Firefox can still tell a wrapped function from a native one.** These are cheap checks, and SpiderMonkey gives no way to close them from page JavaScript (issue #295 verification, P3):
    - An error thrown through a wrapped function carries extra `<anonymous code>` frames: `Date.prototype.getTimezoneOffset.call({})` gives a 4-line stack where the native gives 2, and a recursion-depth probe reaches a different depth.
    - Some error messages are decompiled from the call site: `String.prototype.localeCompare.call(Object.create(null))` says "can't convert this to string" instead of "can't convert Object.create(...) to string".
    - Wrapped getters (`navigator.language`, `document.lastModified`, `HTMLIFrameElement.contentWindow`, the `innerHTML` setter) list `length` before `name`; natively the order follows which one a page reads first.
      Fixed in the same change: constructors (`Date`, `Intl.DateTimeFormat`, `NumberFormat`, `Collator`, `RelativeTimeFormat` and the rest) now list their keys in the native order, and overrides pass the page's own arguments to the native, so a missing argument or a bad receiver fails with the native's message (`URL.createObjectURL.call(o)`, `appendChild()`, `insertBefore()`, `replaceChild()`, the `contentDocument` getter). Measured with a battery of 111 function probes on a local page, extension against none: on Firefox 162, 20 keys differed beyond stack depth before and 10 after, and on Nightly 164 10 after; on Chromium 160 only the recursion depth differs, before and after. Chromium's stacks don't show GeoSpoof's frames.

## Performance Targets

| Operation                | Target                    |
| ------------------------ | ------------------------- |
| Geolocation API overhead | <50ms per call            |
| Popup open time          | <200ms                    |
| Settings save            | <500ms                    |
| Settings load on startup | <1 second                 |
| Geocoding request        | <5 seconds (with timeout) |
| Badge update             | <100ms                    |

## Browser Compatibility

| Browser               | Minimum Version |
| --------------------- | --------------- |
| Firefox               | 140+ (MV3)      |
| Firefox Android       | 140+            |
| Chrome / Brave / Edge | MV3             |
| Safari (macOS)        | 15+             |
| Safari (iOS / iPadOS) | 15+             |
