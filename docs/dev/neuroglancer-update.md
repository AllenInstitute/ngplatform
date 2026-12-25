# Bringing Neuroglancer up to date

The app is built against a fork of Neuroglancer: Google's, with a few changes
of ours and the Allen Institute's branch that bends images, meshes and points
in the browser (`warpfield-transform`). Google's changes every week. Merge it
once a month: the merge of 25 December 2026 took in two months, 42 commits,
clashed in two files, and needed about 20 lines changed in the app.

## Once a month

```bash
node scripts/neuroglancer_behind.mjs
```

This lists what is new in both and the files a merge would clash in. It
changes no branch and no file.

## Merging

1. In the fork's checkout, on a branch of its own:

    ```bash
    git fetch https://github.com/google/neuroglancer master && git merge FETCH_HEAD
    git fetch https://github.com/AllenInstitute/neuroglancer warpfield-transform && git merge FETCH_HEAD
    npm ci --ignore-scripts && npx tsgo --noEmit
    ```

    Where Google has since made a change like ours, take theirs. Ours are the
    commits listed by `git log --no-merges upstream/master..`.

2. Here, link `node_modules/neuroglancer` to that checkout, then:

    ```bash
    npm run typecheck
    npm test
    npm run build && npm run budget
    ```

3. Look for what the type checker cannot see. The [casts into Neuroglancer's
   internals](neuroglancer-casts.md) are where that happens. In December the
   errors of skeleton shaders had moved to a place of their own, and the panel
   would have stopped showing them without a word. So give each kind of layer a
   shader with a mistake in it and see that the panel says so.
4. Compare the same scene in the build before and the build after, in pictures
   and in pictures a second.
5. Push the fork first. Then move the pin in `package.json` and `FORK_SHA` in
   `.github/workflows/ci.yml` together.

## Ours, and why

| Change | Why it is not Google's |
|---|---|
| Side panels left to the host (`externalSidePanels`) | The app shows that state in its own panels but keeps the top row. Google's `chrome: false` removes both |
| Workers supplied by the application | The app's own schemes and data types load in them |
| Downloads limited by bytes, one request for neighbouring pieces, at most six decode workers | Large images over slow lines |
| Fixed rotation for each section, switches beside Sections, an overlay on screenshots | Used by the views and by Capture |
| Resolution widgets laid out by level | Used in the Layers panel |
| S3 and web stores that refuse HEAD, and Google's listing namespace | Public buckets that could not be opened |
