# Changelog — Sorvia BotSwarm

This file documents **the current release only**. It is rewritten from scratch
on every version bump, so what you read here always matches the app you're running.

_Sorvia Development Solutions by HugeFiz_

---

## v1.2.7

### Fixed

- **Bots no longer stutter, freeze or walk a bit and wait.** The bot engine was rebuilt. Bots used
  to share one thread with the app window and take turns thinking about their route, so most of them
  stood still while a few walked. They now run on threads of their own and plan the next stretch
  while still walking the current one. Measured on a local Paper 1.21.11 server, roaming over
  natural terrain:

  | | before | now |
  |---|---|---|
  | 5 bots: time spent moving | 21 % | 99 % |
  | 5 bots: stops per bot per minute | 48.5 | 0.6 |
  | 5 bots: average ping | 168 ms | under 1 ms |
  | 40 bots: time spent moving | 2 % | 98 % |
  | 40 bots: average ping | 288 ms | 4 ms |
  | 40 bots: app memory | 876 MB | 292 MB |

- **Bots are hardly ever dragged back by the server any more.** A rounding error let a bot leaning against a
  block slip through it, which the server then corrected with a visible jump. Bots on 1.21 and newer
  also ran 30 % too fast.
- **Switching *Auto-respawn* off now works.** Dead bots used to respawn anyway.
- **Scaling up during a test** spreads the new bots over additional threads.

### Added

- **Bots move like players**: they turn their head gradually, cut corners, jump at the right moment,
  jump gaps, climb ladders, swim when water is the only way out, and avoid pits they can't leave.
- **Locator bar advice.** On 1.21.6 and newer the locator bar is often what lags a server with many
  players. The console points it out from 50 bots up, and the Analysis tab suggests turning it off.

### Housekeeping

- Version bumped to **1.2.7** everywhere (app, installer output names, documentation).
- The app no longer depends on `mineflayer-pathfinder`; route planning is part of the engine now.
- The caps are unchanged (**1000 bots**, **1440 minutes**), and so are your settings and scenarios.
