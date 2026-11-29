# Conventions

## Guards (added after a mistake repeated)
- Fix overflow, clipped text, overlap and low contrast that the browser check reports before calling UI work done.
- Before calling UI work done, render it in the browser at 390px and 1280px and check overflow, clipped text, overlap and contrast.
- Before finishing, stop the servers and background commands you started; long-lived work goes in a job or the preview.

## Settings parsing
- Every numeric setting read from an API body (gate threshold, daily target, risk) must fall back to its default when the value is not finite. `Number('70%')` is `NaN`, and a `NaN` threshold makes comparison false, so the confidence gate would accept every signal.
- Booleans from the API also accept the strings `"false"`, `"0"`, `"off"`, `"no"`; `Boolean("false")` is `true`.
- Report a test, build or fix as passing only after running it in the same task; quote the command and its result, and write "Not verified:" otherwise.
