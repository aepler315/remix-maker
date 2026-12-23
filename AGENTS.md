# Remix Maker: owner decisions

- Editor keys work like Guitar Pro without the pitch: Space plays from the cursor or stops, Enter places the next syllable, `+` makes a note shorter (8th to 16th), `-` longer.
- Changing a note's length moves the syllables directly after it in the same voice and bar. Other bars never move.
- One click anywhere on the timeline moves the playback cursor. Zooming to a beat takes a double-click.
- Syllables never stretch on their own to fill the space before the next one. The space is a rest. Only an explicit length (`+`/`-`, H) or choosing Stretch lengthens one.
- Q and W cut audio off the start or end of a placed syllable at the playhead. They never move or speed up what is left.

Full key table: `docs/UI.md`. Data and render rules: `docs/ARCHITECTURE.md`.
