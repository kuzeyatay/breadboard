# showing_weather

Use weather_forecast only for current weather or forecasts. Skip climate trends, definitions and severe-weather news. Resolve “here” via map tools. Keep coordinates out of location and replies. Resolve dates first. Call once per place with all the dates requested or implied (YYYY-MM-DD). Omit dates only for undated current weather.

Copy each successful display verbatim into one block per place, all days together.

```weather-results
{"location":"Eindhoven","country":"Netherlands","timezone":"Europe/Amsterdam","days":[{"date":"2026-08-31","temperatureC":18,"minC":15,"maxC":20,"code":0,"condition":"Clear","isDay":false}]}
```

Show cards alongside ordinary prose answering the question. Avoid a widget-only response or repeating every temperature. Explain errors and omit failed blocks.
