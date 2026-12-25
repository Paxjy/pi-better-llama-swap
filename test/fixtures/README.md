# Fixtures

Recorded real `GET http://localhost:8080/v1/models` responses, captured with:

```bash
curl -s http://localhost:8080/v1/models > test/fixtures/models-live.json
```

Re-capture when llama-swap's response shape or the model set changes, and
re-run the tests. Do not hand-edit fixtures to make tests pass — if the shape
changed, the parser should handle it or `docs/how-it-works.md` should change.

- `models-live.json` — captured 2026-12-21, 5 models (loaded + unloaded,
  effort-reporting and non-reporting upstreams).
- `radiance-models.json` — captured 2026-12-24 from a live Radiance instance
  with `curl -s -H "Authorization: Bearer $RADIANCE_API_KEY" http://127.0.0.1:8181/v1/models`
  (one resident model with capabilities/reasoning efforts and image input).
