import assert from "node:assert/strict";
import { test } from "node:test";
import { FORECAST, mockFetch, weatherTool } from "./weather-helpers.js";

// Its own file: the country-name table is built once per process, on the
// first qualifier that is not an ISO code.
test("weather builds its country-name table from a few languages, not every ICU locale", async () => {
  const DisplayNames = Intl.DisplayNames;
  const of = DisplayNames.prototype.of;
  let built = 0;
  let lookups = 0;
  let localeQueries = 0;
  const counting = new Proxy(DisplayNames, {
    construct(target, args) {
      built++;
      return Reflect.construct(target, args);
    },
    get(target, key, receiver) {
      if (key === "supportedLocalesOf")
        return (
          ...args: Parameters<typeof DisplayNames.supportedLocalesOf>
        ) => {
          localeQueries += args[0] ? [args[0]].flat().length : 0;
          return DisplayNames.supportedLocalesOf(...args);
        };
      return Reflect.get(target, key, receiver);
    },
  });
  const intl = Intl as { DisplayNames: typeof DisplayNames };
  intl.DisplayNames = counting;
  DisplayNames.prototype.of = function (code: string) {
    lookups++;
    return of.call(this, code);
  };
  try {
    const { fetch } = mockFetch({
      geocoding: (url) =>
        url.searchParams.get("countryCode") === "FR"
          ? {
              results: [
                {
                  name: "Paris",
                  latitude: 48.85341,
                  longitude: 2.3488,
                  country_code: "FR",
                  country: "France",
                  admin1: "Île-de-France Region",
                  population: 2138551,
                },
              ],
            }
          : {},
      forecast: FORECAST,
    });
    const run = weatherTool(fetch);
    for (const location of [
      "Paris, França",
      "Paris, Frankreich",
      "Paris, Francia",
    ]) {
      const result = await run({ location });
      assert.equal(result.isError, false, location);
      assert.match(result.text, /Paris, Île-de-France Region, France/);
    }
    assert.ok(built <= 10, `DisplayNames built: ${built}`);
    assert.ok(lookups <= 3000, `region lookups: ${lookups}`);
    assert.ok(localeQueries <= 10, `locales queried: ${localeQueries}`);
  } finally {
    intl.DisplayNames = DisplayNames;
    DisplayNames.prototype.of = of;
  }
});
