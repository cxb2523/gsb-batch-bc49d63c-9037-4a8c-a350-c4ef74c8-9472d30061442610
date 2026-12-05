# Source photographs

The developed images in this directory (`showcase.webp` and every `film-*.webp`)
come from six camera RAW files. Two are portraits contributed by the repository
owner and used with his permission; the other four are CC0 files from the
[PIXLS.US raw sample repository](https://raw.pixls.us/).

None of the RAW files are committed — `samples/` is gitignored. The four CC0
files can be downloaded again from the URLs below into `samples/` under the
names in the tables; the two portraits are not published for download. Running
`node tools/showcase.mjs` re-renders every tile from whatever is present.

## The two portraits

`samples/IMG_3570.dng` and `samples/IMG_3944.dng` are **not** under a public
licence. They are used here by permission of the photographer, who is the owner
of this repository.

| | |
| --- | --- |
| Photographer | the repository owner, [DatanoiseTV](https://github.com/DatanoiseTV) (credited in the files' EXIF as retrospektive.org) |
| Model | Saralynn Van Doll |
| Terms | all rights reserved; used in this repository with the photographer's explicit permission. Not CC0, not public domain. Reusing these two frames or the tiles derived from them outside this project needs the photographer's permission, and — because the subject is identifiable — the model's. |
| Camera | Canon EOS 6D |
| Lens | EF 85 mm f/1.8 USM |
| Taken | 2013-09-15 |

### `IMG_3570.dng`

| | |
| --- | --- |
| Subject | Model in a red dress leaning on the bonnet of a 1965 Ford Mustang in a garage |
| Exposure | ISO 400, 1/125 s, f/4.5, 85 mm |
| Image size | 5568 x 3708 |
| SHA-256 | `9ecf6845f7d47e8787a28089063e1da95f05cb9cf9ca8cb947fd60040e970925` |
| Used for | `film-clean`, `film-portra-400`, `film-velvia-50`, `film-tri-x-400` |

The frame carries a saturated red against the pale teal of the car and a large
area of skin lit by a single soft source, which is why it is the one negative
the first row of the collage renders four ways: it separates a portrait
negative, a slide film and a B&W stock without the differences collapsing into
a few degrees of hue.

### `IMG_3944.dng`

| | |
| --- | --- |
| Subject | The same model seen through the open window of a black car |
| Exposure | ISO 1250, 1/160 s, f/2.8, 85 mm |
| Image size | 5568 x 3708 |
| SHA-256 | `c39f55a12c5247801be0fa9ed47d364808bd8d87d5a480a27bd2f69d5fa7f379` |
| Used for | `film-tri-x-pushed` |

Shot at ISO 1250 in available light, dark, and full of specular reflections off
black paint and glass — the conditions a fast B&W film actually gets pushed in.

## The four CC0 files

Each is published on raw.pixls.us under the
[Creative Commons CC0 1.0 Public Domain Dedication](https://creativecommons.org/publicdomain/zero/1.0/):
contributors submit a file only by agreeing that they own it and "hereby release
it under the CC0 license into the public domain". CC0 places no condition on
reuse or redistribution, including of derivatives; the credits below are given
because they are the right thing to record, not because the licence demands them.
The SHA-256 of each download should match the value listed, which is also the
checksum the repository publishes.

### `showcase-mountain-lake.cr2`

| | |
| --- | --- |
| Subject | Snow-covered mountain mirrored in a lake |
| Photographer | Christopher Petroff |
| Licence | [CC0 1.0 Public Domain Dedication](https://creativecommons.org/publicdomain/zero/1.0/) |
| Source | [raw.pixls.us, file 2203](https://raw.pixls.us/getfile.php/2203/nice/Canon%20-%20EOS%20Rebel%20T4i%20-%20RAW%20%283%3A2%29.CR2) |
| Repository page | <https://raw.pixls.us/> (search for Canon EOS Rebel T4i) |
| Original filename | `Canon - EOS Rebel T4i - RAW (3:2).CR2` |
| Camera | Canon EOS Rebel T4i |
| Lens | EF-S 18-135 mm f/3.5-5.6 IS STM |
| Taken | 2017-05-23 |
| Exposure | ISO 100, 1/250 s, f/10 |
| SHA-256 | `65257f38bc68a11b9185ac710b3a442a19aa1c082afb01b668bf33e6836b6b2d` |
| Used for | `film-ektar-100`, `film-bleach-bypass` |

### `showcase-night-street.cr2`

| | |
| --- | --- |
| Subject | Wet city street at night |
| Photographer | not stated (submitted anonymously; CC0 waives attribution) |
| Licence | [CC0 1.0 Public Domain Dedication](https://creativecommons.org/publicdomain/zero/1.0/) |
| Source | [raw.pixls.us, file 6457](https://raw.pixls.us/getfile.php/6457/nice/Canon%20-%20EOS%20Kiss%20F%20-%20RAW%20%283%3A2%29.CR2) |
| Repository page | <https://raw.pixls.us/> (search for Canon EOS Kiss F) |
| Original filename | `Canon - EOS Kiss F - RAW (3:2).CR2` |
| Camera | Canon EOS Kiss F |
| Lens | not recorded |
| Taken | 2023-03-19 |
| Exposure | ISO 800, 1/200 s, f/1.4 |
| SHA-256 | `12402b46f3cfaa66a671c7b6524c741dd17d6a2add3bc6cc41dcaf1570b0e722` |
| Used for | `film-cinestill-800t`, `film-cross-process` |

### `showcase-dry-grass.cr2`

| | |
| --- | --- |
| Subject | Dry grasses in low autumn sun |
| Photographer | not stated (submitted anonymously; CC0 waives attribution) |
| Licence | [CC0 1.0 Public Domain Dedication](https://creativecommons.org/publicdomain/zero/1.0/) |
| Source | [raw.pixls.us, file 866](https://raw.pixls.us/getfile.php/866/nice/Canon%20-%20EOS%20100D%20-%20RAW%20%283%3A2%29.CR2) |
| Repository page | <https://raw.pixls.us/> (search for Canon EOS 100D) |
| Original filename | `Canon - EOS 100D - RAW (3:2).CR2` |
| Camera | Canon EOS 100D |
| Lens | EF-S 18-55 mm f/3.5-5.6 IS STM |
| Taken | 2016-10-09 |
| Exposure | ISO 100, 1/200 s, f/11 |
| SHA-256 | `85e62ea5ea658684964a61696660ffccca2a0c60fc1a2a72b30e6357a095f5e7` |
| Used for | `film-expired-gold-200`, `film-tmax-3200` |

### `showcase-street-cyclist.dng`

| | |
| --- | --- |
| Subject | Cyclist crossing a city street |
| Photographer | not stated (submitted anonymously; CC0 waives attribution) |
| Licence | [CC0 1.0 Public Domain Dedication](https://creativecommons.org/publicdomain/zero/1.0/) |
| Source | [raw.pixls.us, file 5818](https://raw.pixls.us/getfile.php/5818/nice/Ricoh%20-%20GR%20IIIx%20-%2014bit%20%283%3A2%29.DNG) |
| Repository page | <https://raw.pixls.us/> (search for Ricoh GR IIIx) |
| Original filename | `Ricoh - GR IIIx - 14bit (3:2).DNG` |
| Camera | Ricoh GR IIIx |
| Lens | fixed 26.1 mm f/2.8 |
| Taken | 2022-05-20 |
| Exposure | ISO 100, 1/250 s, f/4 |
| SHA-256 | `1e318af31be4baa9949f0ed4af5cfe8ffb2c180e2c12926cd75ac1d029bb0fae` |
| Used for | `film-selenium-print` |

## What was done to them

Every tile is a full pass through the application: the RAW is decoded by
`rawcore`, developed with the app's own auto tone as the baseline, given the
film stock and the chemistry named in its caption, and written out through the
shipped export path at 1100 px on the long edge. Nothing is retouched
afterwards; the collage only scales the exports, lays them out and draws the
captions.

Four tiles carry a deliberate deviation from that baseline, all of them
ordinary controls of the application rather than post-processing: the two night
frames are printed half a stop up from auto tone so they read at thumbnail
size, the CineStill tile runs halation at 1.5x its stock strength for the same
reason, the expired Gold tile is printed 0.4 stops down so the age fog does not
take the faded dyes with it, and the selenium print is given half a stop less
paper exposure. `tools/showcase.mjs` holds the exact settings behind every tile.
