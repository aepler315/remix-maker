# Remix Maker: owner decisions

- The path is: upload the voice, map its words, tap it in. New projects open on Map voice, and Place opens in tap in while nothing is placed. Nobody should have to time syllables by hand.
- Tap in: the playhead jumps to a section start where a voice would come in, the user says ready (Space), the song runs, and each press places the next word, held until the release. A quick tap plays it at its natural length.
- One tap or Enter places a whole word (owner, 2026-12-23). The Place menu switches to syllables, and K splits a placed word.
- Dropping a chunk on another joins them. Joined chunks have no gap, move together, and share a seam that snaps and can be dragged. Never lose a chunk to a drop.
- Everything snaps to 1/64 beat by default; the Snap menu changes it.
- The editor never shows the whole song (15 s at most), and playback on any screen comes in close. Jumping goes through the section strip.
- Editor keys work like Guitar Pro without the pitch: Space plays from the cursor or stops, Enter places the next syllable, `+` makes a note shorter (8th to 16th), `-` longer.
- Changing a note's length moves the syllables directly after it in the same voice and bar. Other bars never move.
- One click anywhere on the timeline moves the playback cursor. Zooming to a beat takes a double-click.
- Syllables never stretch on their own to fill the space before the next one. The space is a rest. Only an explicit length (`+`/`-`, H) or choosing Stretch lengthens one.
- Q and W cut audio off the start or end of a placed syllable at the playhead. They never move or speed up what is left.
- Auto-draft (2026-12-24): the as-spoken draft is the closest to what the owner wants. Its voice comes in a bar after the section starts, answering the tune, never on the section's first bar when the phrase leaves room.
- Auto-draft says a line twice, then moves to the next line of the recording, or a previous one. Never the same line four times when the clip has others.

Full key table: `docs/UI.md`. Data and render rules: `docs/ARCHITECTURE.md`.
