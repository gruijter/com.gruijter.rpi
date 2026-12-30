# Tests

`npm test` runs all cases, without Homey, RPi or network (only localhost). `/test/` is not part of the app package.

| File | Covers |
| --- | --- |
| `cases/rpi.test.js` | Reading system info, statistics, GPIO, containers and users (fake shell output) |
| `cases/device.test.js` | Polling, detection of GPIO and tiles, GPIO, user and container flows, network speeds, flow card listeners |
| `cases/ssh.test.js` | Login, keys, pairing, repair, deleting, login and logout log, views and languages (local SSH server) |

`manual.js` is a manual check against a real RPi.
