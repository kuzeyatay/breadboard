# Integrated Upstream Source Snapshots

Breadboard adapts Cadence's normalized delta update and episodic vote in
`dashboard/src/vendor/cadence/episodic-vote.ts` to rank scoped suggestions
from accepted and dismissed choices. The port retains the upstream GPL-3.0
license, which is included with the desktop license notices.
[Pinned Cadence source](https://github.com/muellerberndt/cadence/tree/3961509cbb18071621e428b4c1f781b5d8a322da)

Music Producer uses separately prepared runtime integrations rather than adding
another vendored source tree. Its explicit setup downloads MIT ACE-Step source
at `ca1e85fe9430179831e6bc6be790c332190a3866` and selected model assets from
`ACE-Step/Ace-Step1.5` at `19671f406d603126926c1b7e2adc169acbcade22`, retaining
notices in user data. Optional separately installed AGPL Resonant is reviewed
against `6ffe24328dce838b261c8ab5e0586bfa08e31b4f`; its implementation is not
copied into Breadboard. See [Music Producer](MUSIC_PRODUCER.md) for contracts,
license links and setup boundaries. A process boundary alone does not settle
licensing obligations.

Breadboard commits the upstream projects it integrates as ordinary files. A
fresh clone therefore contains the source needed to inspect, build, and adapt
those integrations without initializing Git submodules or cloning dozens of
repositories separately.

These trees are source snapshots, not claims of authorship. Each project keeps
its upstream license, notices, and contribution guidance. GitHub Linguist marks
the snapshots as vendored so their language mix does not overwhelm
Breadboard's own repository statistics.

## Snapshot policy

- The manifest records the upstream origin, branch, and base revision used for
  each snapshot.
- Local nested `.git` directories are workstation metadata and are never part
  of the Breadboard repository.
- The committed files reflect the working trees at import time. Breadboard's
  local Hermes terminal-permission integration, aircursor gesture adjustments,
  and Vibe Trading lockfile
  adjustments are layered on their recorded base revisions.
- Upstream submodules that were not materialized are omitted:
  `vendor/inbox-zero/apps/web/app/(marketing)`, `vendor/mem0/evaluation`, and
  `vendor/Vvvebjs/demo/landing`.
- Reproducible bulk corpora and media are omitted to keep clones and GitHub
  operations practical: `vendor/harvey-labs/tasks`, HyperFrames producer test
  fixtures, `vendor/pxpipe/eval`, and
  `vendor/Resource2Skill/skills_wiki`, and the `vendor/api-anything/docs/media` demo
  recordings. Screenpipe's downloadable ONNX Runtime archive
  is omitted as well.
- Stirling PDF's two test private-key fixtures are intentionally omitted. No
  runtime credentials, generated workspaces, dependency installs, or nested
  repository histories are included.
- LFS-backed files that remain in a snapshot are committed as ordinary Git
  blobs; the imported attribute files disable their upstream LFS filters.

The snapshot contains approximately 122,000 upstream files (3.3 GiB before Git
compression) after those exclusions.

## Refreshing a snapshot

1. Update the nested upstream checkout and review its license and changes.
2. Stage its tracked working-tree files explicitly as ordinary files; never
   stage the directory as a gitlink.
3. Preserve the exclusions above, update this revision table, and keep the
   top-level Linguist entry in `.gitattributes`.
4. Verify that the outer index contains no mode `160000` entries, no file
   approaches GitHub's 100 MiB limit, and no secrets or private keys are staged.
5. Build or test the Breadboard integration that consumes the snapshot.

## Revisions

| Directory | Upstream origin | Branch | Base revision |
| --- | --- | --- | --- |
| `dashboard/src/lib/speech/clap/upstream` (detector source + license only) | https://github.com/TzurSoffer/clapDetection | `master` | `4464865ba69dbe96462ccc678fb3c75b5515f647` |
| `vendor/affine` | https://github.com/toeverything/AFFiNE | `canary` | `2ee701d2c51315a77f3229a31fdb24161872c3e8` |
| `vendor/agent-loop-engineering-kit` | https://github.com/AlekseiUL/agent-loop-engineering-kit.git | `main` | `d8c814e9259824ee57018d2b6fde88b2dc5840d2` |
| `vendor/agent-reach` | https://github.com/Panniantong/agent-reach | `main` | `241b02870892525e009bceaa7823d3f7b6c6f617` |
| `vendor/agent-skills` | https://github.com/addyosmani/agent-skills | `main` | `d2478bf0c73a6357df39a3ed6aff16acaa218843` |
| `vendor/AI-Youtube-Shorts-Generator` | https://github.com/Anil-matcha/AI-Youtube-Shorts-Generator | `main` | `c30376e94326f8674793c960b482eb532ffbf1f6` |
| `vendor/aircursor` | https://github.com/FarzamFattahi/aircursor.git | `main` | `692ebbe71e1c9afa78c640eb9bc79bde385e1a75` |
| `vendor/anydoc` | https://github.com/firecrawl/anydoc | `main` | `4a45addbd607e8b59f0c263bca26aab228e10370` |
| `vendor/api-anything` | https://github.com/goodnight000/api-anything | `main` | `985ae8f65f4c4918f24080bd7dbaf51fe92e6bf6` |
| `vendor/audio-analyzer-rs` | https://github.com/JuzzyDee/audio-analyzer-rs | `main` | `0387fe1630ff0fc7f71bf656be81f3b1f400dda8` |
| `vendor/auto-claude-code-research-in-sleep` | https://github.com/wanshuiyin/auto-claude-code-research-in-sleep | `main` | `a5fcc6970f08d45f6a2100abef4d5d234a1cef25` |
| `vendor/bolt-slides` | https://github.com/stackblitz/bolt-slides | `main` | `53b55bcf365dc2864fac29e7a5594213611142be` |
| `vendor/book-to-skill` | https://github.com/virgiliojr94/book-to-skill | `master` | `b4b373351d0bdf07de0270eef5276aaeaa2f1ffe` |
| `vendor/bullshit-detector` | https://github.com/SerhiiKorniienko/bullshit-detector | `main` | `7b8fac1857eba19d25665825793dfbaf0414c6bf` |
| `vendor/buzz` | https://github.com/block/buzz.git | `main` | `934f3325c3fdaa3a6f23134b74518139aac8ca3f` |
| `vendor/career-ops` | https://github.com/santifer/career-ops | `main` | `cf0d011067b27217ca05c546652fa362f5e028df` |
| `vendor/codex` | https://github.com/openai/codex | `main` | `2b5bdcf67547860f2e5c5a605009a70026796b2b` |
| `vendor/Cognivia` | https://github.com/SNOWTEAM2023/Cognivia/ | `main` | `fbfa49a8e9a393b2fc8e8abcb3f547e349e0f523` |
| `vendor/comfyui` | https://github.com/comfy-org/comfyui | `master` | `2eb609766a749e3104485979615e062e401bab97` |
| `vendor/daily_stock_analysis` | https://github.com/ZhuLinsen/daily_stock_analysis | `main` | `235c898a6da8a5229465d49230b479cd92192867` |
| `vendor/deep-research` | https://github.com/dzhng/deep-research.git | `main` | `8df5f9b6d8c8f9942ae5e8950972248a152c4f3d` |
| `vendor/DeepTutor` | https://github.com/HKUDS/DeepTutor | `main` | `37c3db6df7e886aee4f61c97ec5e618b8ab379e8` |
| `vendor/deer-flow` | https://github.com/bytedance/deer-flow.git | `main` | `99c926b7bbcd0570870bc24ceb13ab934935f49c` |
| `vendor/diagram-design` | https://github.com/cathrynlavery/diagram-design | `main` | `09df49d8d1a1c7fb2efdfcdc7a2a0713534350a6` |
| `vendor/doory` | https://github.com/shaongitbd/doory | `main` | `a05f1a86ecf8b7769b6329387f071b3ca988e126` |
| `vendor/emilkowalski-skills` | https://github.com/emilkowalski/skills | `main` | `de33dbed000212b54400a33767d1e4d03654db2a` |
| `vendor/goal` | https://github.com/secemp9/goal | `main` | `0161050d73ee1b3ec71d92ef88a3c0d0725ed65f` |
| `vendor/gods-eye-view` | https://github.com/bilawalsidhu/gods-eye-view | `main` | `314a0e1c2ef668cb110674b737e19a44ff6fc1ef` |
| `vendor/hallmark` | https://github.com/nutlope/hallmark | `main` | `13ac0ec7e148655948100b6396439e481361d690` |
| `vendor/harvey-labs` | https://github.com/harveyai/harvey-labs | `main` | `55510f0e609ffa5cf6f5df17d9a813ce4bb33d0c` |
| `hermes-agent` | https://github.com/nousresearch/hermes-agent | `main` | `4f5c688775a4ba850d7d3adc5dfd54efcf39ebd3` |
| `vendor/human-review` | https://github.com/petergyang/human-review | `main` | `dbcb7a69fa4739c4245ee178468f2bc2d6fb2991` |
| `vendor/hyperframes` | https://github.com/heygen-com/hyperframes | `main` | `29f004cfc04b351bf38a8b28b20916bb5bad9fc4` |
| `vendor/iFixAi` | https://github.com/ifixai-ai/iFixAi | `main` | `4ac9cc1c8765427300d98dc30855c18349610cf1` |
| `vendor/inbox-zero` | https://github.com/elie222/inbox-zero | `main` | `0006bea20b141d7386d76d32a6e4551c8333dd59` |
| `vendor/loopx` | https://github.com/huangruiteng/loopx | `main` | `924213b86ba7788bdb83ebecab9569ec6cd79b41` |
| `vendor/manim` | https://github.com/3b1b/manim | `master` | `01030ac5d23bc294ccb93cbfcda260f2d20dda62` |
| `vendor/MatrAIx-Persona-8B` | https://github.com/MatrAIx-ai/MatrAIx-Persona-8B | `main` | `2418b37ffb99f79c0a7d4b3dd4e461ced498aefc` |
| `vendor/mcp-google-images-search` | https://github.com/srigi/mcp-google-images-search | `main` | `e9c515eda45807d80d9ccc993be781d0ee13d47b` |
| `vendor/mem0` | https://github.com/mem0ai/mem0 | `ts-v3.3.1` | `94c3fe9f238f3dbf29c9ce98643bd71eb13077cd` |
| `vendor/meta-prompting` | https://github.com/meta-prompting/meta-prompting | `main` | `dc406edd3855b378c1bb8604ca00397e01ea2513` |
| `vendor/MoneyPrinterTurbo` | https://github.com/harry0703/MoneyPrinterTurbo | `main` | `bdc45823a15efd438ba88d27bcba3a2e377c867c` |
| `vendor/nango` | https://github.com/NangoHQ/nango.git | `master` | `ddd0b201cd7ac31c2a5e278da531f1a065203abd` |
| `vendor/oh-my-hermes` | https://github.com/rlaope/oh-my-hermes | `main` | `080030ccef0d3c15123a3f7478b671a0d2ddcf22` |
| `vendor/open-alpha-arena` | https://github.com/etrobot/open-alpha-arena | `main` | `15d47c1d48969f63419954927478cdad8a36a6b2` |
| `vendor/OpenExecutive` | https://github.com/SenteLabsAI/OpenExecutive | `main` | `755d8ec13083bc231b2d9c331af48ff5df902a81` |
| `vendor/opencode` | https://github.com/anomalyco/opencode | `dev` | `017a5977d2107092007623e507fc5c6eb337d3b2` |
| `vendor/OpenMontage` | https://github.com/calesthio/OpenMontage | `main` | `4eab34c5cfcccaa4f1970554928feccce73ee930` |
| `vendor/OpenPlanter` | https://github.com/ShinMegamiBoson/OpenPlanter | `main` | `81d75620ff50a69f576bc19a8bb17738e952387a` |
| `vendor/openmaic` | https://github.com/THU-MAIC/OpenMAIC | `main` | `dfebbcf33f3a56064129903faeab70a9e4243146` |
| `vendor/openscience` | https://github.com/synthetic-sciences/openscience | `main` | `74ee13cdd1e086effd7a616a7c0bbad678bc5e51` |
| `vendor/openwork` | https://github.com/different-ai/openwork | `dev` | `776a0646be968842f73d523f3c56372a9ee4ed82` |
| `vendor/paper-orchestra` | https://github.com/google-research/paper-orchestra | `main` | `d9bae997e793a015ed38bb1605be9eb58c00284f` |
| `vendor/patent-disclosure-skill` | https://github.com/handsomestWei/patent-disclosure-skill | `main` | `ecd62fdb45b9792bb5fb2ebe8dc61157e04faab0` |
| `vendor/penecho` | https://github.com/penecho/penecho | `main` | `5d14d54b5a8d06dab4cb6a865f2547556e5ff842` |
| `vendor/postiz-app` | https://github.com/gitroomhq/postiz-app | `main` | `cf4c432c00c9db775ea1b1f12480a8e2b89aec32` |
| `vendor/premortem` | https://github.com/expectedparrot/premortem | `main` | `724247b820e2bab3613e1055d990ee0efc963a83` |
| `vendor/PRAXIST` | https://github.com/sapientinc/PRAXIST | `main` | `7af6a26747ed8ce23b7147ec3243ad21c8346679` |
| `vendor/prompt-engineering-guide` | https://github.com/dair-ai/prompt-engineering-guide | `main` | `57673726396dd94acb23bdb1e67f27c78ee85a8e` |
| `vendor/pxpipe` | https://github.com/teamchong/pxpipe | `main` | `fdae9c336a6bc2213173e23ffb776018493ae768` |
| `vendor/Resource2Skill` | https://github.com/microsoft/Resource2Skill | `main` | `7f101b4cfe214cc496d085a34efac528a17cc375` |
| `vendor/reverse-skill` | https://github.com/zhaoxuya520/reverse-skill | `main` | `c60eeeeec064553058b321eafdc3d2af4bc02ede` |
| `vendor/ruflo` | https://github.com/ruvnet/ruflo | `main` | `4ac1ab9ff3ee8f0406cfa97fe463944d9b110e9a` |
| `vendor/scientific-agent-skills` | https://github.com/k-dense-ai/scientific-agent-skills | `main` | `757b63b1c09798a45c79eea542c9b55dbe04e502` |
| `vendor/screenpipe` | https://github.com/screenpipe/screenpipe | `main` | `ef1d14a6a1a65cc931d4f27fc96bfdb1820e2143` |
| `vendor/ShapeR` | https://github.com/facebookresearch/ShapeR | `main` | `8e9bd5b25a075bdd2fc4d60027d27e515fa11769` |
| `vendor/sim` | https://github.com/simstudioai/sim | `main` | `e741923f72c310bba6c508132bb2d342f904ed64` |
| `vendor/SolidworksMCP-python` | https://github.com/andrewbartels1/SolidworksMCP-python | `main` | `a6d1f1be409547c43503dc4a4dcf2c39e6d99096` |
| `vendor/soundshuman` | https://github.com/aashaexo/soundshuman | `main` | `a45cfbba9fde843d670e553a0aa98f6a23d7fb28` |
| `vendor/stable-fast-3d` | https://github.com/Stability-AI/stable-fast-3d | `main` | `ff21fc491b4dc5314bf6734c7c0dabd86b5f5bb2` |
| `vendor/stirling-pdf` | https://github.com/Stirling-Tools/stirling-pdf | `main` | `833d951fd0f8ba946138def5a93eab7e1e877850` |
| `vendor/subsai` | https://github.com/absadiki/subsai | `main` | `5ed78a85d2b868a907c811404f7cd9179db39968` |
| `vendor/timeline-studio` | https://github.com/MartinDelophy/ai-video-editor | `main` | `8891c08072f015fe97634d6eefd8e5aaef1be3df` |
| `vendor/tradingagents` | https://github.com/tauricresearch/tradingagents | `main` | `271e8c88a9874cae3f4ba8059b78301c13fa9e18` |
| `vendor/ts-fsrs` | https://github.com/open-spaced-repetition/ts-fsrs | `main` | `cdec8d2f8340f8e62ced596c1da02e20e70073f0` |
| `vendor/unlazy` | https://github.com/Leonxlnx/unlazy | `main` | `754d9a68109e39b836cc72a39fb9a823f9d6b613` |
| `vendor/unslop` | https://github.com/asavvin-pixel/unslop | `main` | `5e6bac5891a214d3acdfaa296e4c7a5c73ab801e` |
| `vendor/Vibe-Trading` | https://github.com/HKUDS/Vibe-Trading | `main` | `b3059dca26cea320accc24ba17060830d2f6a22b` |
| `vendor/video-use` | https://github.com/browser-use/video-use | `main` | `8e94eb04d22c5de30bd0febd2cd06fb4103949dd` |
| `vendor/vimax` | https://github.com/hkuds/vimax | `main` | `05a48943878312d88fe5a016c12a9654940ecc43` |
| `vendor/voicebox` | https://github.com/jamiepine/voicebox | `main` | `51f49dea198384b4eb6087b72c17057c6eb1c1cd` |
| `vendor/vox-director` | https://github.com/Alisa0808/vox-director | `main` | `668ec3946fe0139bc985313b15c1a300fca42f94` |
| `vendor/Vvvebjs` | https://github.com/givanz/Vvvebjs | `master` | `1acbab7ebfe3e7b004f1f18c039d26550fc04bd8` |
| `vendor/wardrobe` | https://github.com/tandpfun/wardrobe | `main` | `f44006cce7e4779e595a35b25fbbc8dabc68d7e4` |
| `vendor/watch` | https://github.com/bradautomates/claude-video | `main` | `0b7ada9a8c2fb08f1f52cb21c02ae39261338739` |
| `vendor/watermarks-remover` | https://github.com/guillaumemeyer/watermarks-remover | `main` | `ff5db594f189373b80afde42449b5ad952270c95` |

## Additional integrated trees

The following IDs identify exact Breadboard trees at `994d39ffe84c` before
the directory move. They include local adaptations. The upstream column
uses a recorded receipt where one exists. A local tree alone does not
establish an upstream revision or authorize redistribution.

| Directory | Breadboard Git tree | Recorded upstream commit |
| --- | --- | --- |
| `vendor/OfficeCLI` | `e859ea16ac1caf3fb2dca45074484444d9d12c65` | `fd4adab4dbe3283b62e3edcfad124dd648fa74bc` |
| `vendor/agency-agents` | `344b8155660ce80d9253aafb4b85a1eebbb6cfed` | Local tree only |
| `vendor/codenotch` | `e47dda7165635b3fdf8611f69415588828eebfa1` | Local tree only |
| `vendor/feynman` | `f4dc6a418a3cb5d012776227f26f0cc43b181fb7` | Local tree only |
| `vendor/freellmapi` | `db8417acb998af6c68f5c9ebc14aebf1627dbc97` | `4c8c2f834b587b6acc3f00698ad8f6468bea1aa2` |
| `vendor/genoffice` | `cc5d41c1d7a3b7fca5db5f634bbb178f9496201f` | `f68df70e222d47aa08211f9a2d7748c610d1d6aa` |
| `vendor/google-flow-mcp` | `bea3f43ab8e2d4ca1b126fc185e9dd47c05889f5` | `6826452a4a2e93bf7313d1be1626a9034fd7dc27` |
| `vendor/markdown-to-pdf-action` | `da2e283f1039f43e6907069c5c243a5e5b73430e` | Local tree only |
| `vendor/opencode-skill-ascii-art-diagrams` | `3af0538e82004589186cc60b8475efbb11b8acb6` | Local tree only |
| `vendor/reader` | `76748b88c868675e63e82332f2ff484989eaae0b` | Local tree only |
| `vendor/scriberr` | `fc9bee80767022f2cf5bf70ca21bef73f54294c9` | Local tree only |

## Source receipts for packaging

Every vendored tree is ordinary tracked files, never a gitlink or a nested
checkout (2026-11-10: the last eight gitlinks were converted). The packaging
scripts therefore cannot `git rev-parse` inside a tree; each package that verifies a source receipt
carries a tracked `BREADBOARD_SOURCE_COMMIT` receipt naming the reviewed
upstream commit, and `desktop/scripts/pinned-source-checkout.mjs` checks that
the receipt matches the pin and that the tree byte-matches the index. When a
snapshot is updated, update the receipt, the table above, and the pin in the
packaging script together. Any `.git-upstream-metadata/` directory beside a
snapshot is ignored upstream history kept for reference only.
