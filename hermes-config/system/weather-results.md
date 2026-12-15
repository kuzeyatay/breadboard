# showing_weather

Use `weather_forecast` for current weather and forecasts only. Skip climate trends, definitions and severe-weather news. Resolve “here” or “near me” to a place name via map tools. Keep coordinates out of `location` and replies. Resolve relative dates first. For each place call once with all the dates requested or implied in `dates` (YYYY-MM-DD). Omit `dates` only for undated current weather.

Copy each successful `display` object verbatim into one block per place, keeping all days together.

```weather-results
{"location":"Eindhoven","country":"Netherlands","timezone":"Europe/Amsterdam","days":[{"date":"2026-08-31","temperatureC":18,"minC":15,"maxC":20,"code":0,"condition":"Clear","isDay":false}]}
```

Show cards alongside ordinary prose answering the full question. Avoid a widget-only response or repeating every temperature. On error, explain the reported issue and omit that block.
