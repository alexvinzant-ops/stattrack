# FK-059 StatTrack foundation

- Base `3f4b420` reproduced the PWA freshness failure (`ℹ pass 63`, `ℹ fail 1`). The 57-test ST-001 subset now passes 57/57.
- `npm test` → `ℹ tests 68`, `ℹ pass 68`, `ℹ fail 0`. Git sets text checkouts to LF. The builder matches legacy CRLF checkouts and the freshness test still compares exact content.
- Tracked `AGENTS.md` routes Claude to `/lean-mode` and Codex to `@ponytail` lite with the batch and basketball skills. The modes stay in their own lanes.
- Real Events CSV from Ally, `fk068-district-prep-dec23/sources/stattrack-events.csv` (Dec. 23 snapshot), False River, Dec. 18, game `Gecc79b58b5`. ST-002 CLI returned `complete:true`.

| Period | GCS PTS/REB/AST/TO | False River PTS/REB/AST/TO |
| --- | --- | --- |
| Q1 | 17 / 15 / 2 / 4 | 16 / 8 / — / 0 |
| Q2 | 24 / 13 / 4 / 6 | 9 / 5 / — / 3 |
| Q3 | 20 / 10 / 3 / 5 | 8 / 5 / — / 2 |
| Q4 | 17 / 6 / 4 / 2 | 9 / 3 / — / 0 |
| Sum = final box | 78 / 44 / 13 / 17 | 42 / 21 / — / 5 |

- Each quarter and all eight sums matched the local app mock's box scores. The companion Games CSV confirms 78–42. False River AST sums to the exported zero, with `oppTracked.AST:false`, so the card displays —.
- The offline player export emitted nine roster records and 354 official feed rows with the exact source event IDs. All GCS player IDs in the feed resolved against that snapshot's Players CSV. See the README for field and null handling.
- The live bound app was untouched. `git diff main...HEAD -- apps-script/` is empty. Ev controls merge and authorizes deployments separately.
- Risk: the exports are snapshots. Entry timestamps can trail the play on film, and opponent coverage depends on what the scorer logged.
