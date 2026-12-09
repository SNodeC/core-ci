# Build timing tiles

Chrome measured the seven timing tiles on the build page for `snodec/5.0.0/rocky-9-x86_64` in the recorded local GitHubSim wave. At each viewport it moved the dashboard cursor through all 129 seconds from enrollment at 08:45:14 UTC to publication at 08:47:22 UTC on 9 December 2026. All seven tiles kept the same position, width and height at every sample. The section and the track below it also kept their positions. [Per-second measurements](build-timing-lifetime.csv)

| Viewport | Dashboard tile widths | Tile rows | Dashboard height, min–max | Maximum shift | Exported reference height | Screenshot pair |
| ---: | --- | ---: | --- | ---: | ---: | --- |
| 1440 px | 7 × 104 px | 1 | 31.1875–31.1875 px | 0 px | 31.1875 px | [1440 px](../screenshots/build-timings/build-1440.png) |
| 900 px | 7 × 104 px | 1 | 31.1875–31.1875 px | 0 px | 31.1875 px | [900 px](../screenshots/build-timings/build-900.png) |
| 760 px | 7 × 104 px | 2 | 66.375–66.375 px | 0 px | 31.1875 px | [760 px](../screenshots/build-timings/build-760.png) |

The refreshed reference defines 104 px columns with 12 px horizontal and 4 px vertical gaps. A later rule in the same export overrides them with seven automatic columns and 22 px gaps. Its rendered tile widths ranged from 177.98 to 192.05 px at 1440, 100.84 to 114.91 px at 900, and 80.84 to 94.91 px at 760. The dashboard applies the owner's fixed widths. Six tiles fit across its 697 px content area at 760. The seventh occupies a second line, moving the track 35.1875 px below the mockup. At 1440 and 900 the track's vertical position matches the mockup exactly. [Exported HTML](../overview-redesign.html)

Across all three widths and all seven tiles, the label and value matched the reference on font family, size, weight, text colour, padding and border. Labels are 11 px muted Geist and values are 13 px semibold Geist. Long dated values can end in an ellipsis and the tooltip retains the full UTC timestamp. The element table includes both pages' coordinates, tile dimensions, measured styles and displayed values. [Element comparison](build-timing-elements.csv)

The local dashboard integration test passed. It also checked the tile geometry on a deterministic history spanning queue, dispatch, claim, completion, publication, removal and republication. The owner-supplied amendment passed its input and result SHA-256 checks. The production count is 8,563 source lines plus 218 DDL, exactly the new 8,781 ceiling. The enforced source check passed. Relative to the preceding review, production growth is zero lines and the browser tests grew by 36 net lines.
