# Third-party notices

Pixel Agent Office (the Pixel Office app) is MIT-licensed; see [LICENSE](LICENSE). The development
harness under `.claude/` includes material adapted from the projects below. The app itself
(`src/`) does not include code from them.

## 10x-Team

- Source: https://github.com/Jaan-Mustafa/10x-Team
- License: MIT (a copy is also kept at `.claude/skills/10x-team/LICENSE`)
- Derived files: the role skills in `.claude/skills/` (`10x-team`, `cto`, `product-manager`,
  `principal-architect`, `staff-engineer`, `engineering-manager`, `senior-engineer`,
  `devops-engineer`), the agents in `.claude/agents/`, the commands in `.claude/commands/`, and
  the workflow they implement (also described in `CLAUDE.md`). The hooks in `.claude/hooks/` were
  written for this repository to enforce that workflow. All of these were modified.

```text
MIT License

Copyright (c) 2026 Md Rizabul

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## gstack

- Source: https://github.com/garrytan/gstack
- License: MIT
- Derived files: `.claude/tools/browser-detect.sh` (probe logic from gstack's `browse` skill),
  `.claude/tools/aside_repl.py` (a Python port of gstack's `bin/gstack-aside-repl`) and the
  procedure in `.claude/skills/e2e-browser/SKILL.md` (based on the `browse` skill, with
  Playwright instead of gstack's own browser). All of these were modified.

```text
MIT License

Copyright (c) 2026 Garry Tan

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## npm dependencies

The app is built with npm packages (Electron, React, electron-vite, electron-builder and others,
listed in `package.json` and pinned in `package-lock.json`). Each keeps its own license, recorded
in its package metadata under `node_modules/`. The packaged app bundles React and React DOM (MIT)
in its renderer code and ships the Electron runtime with its own license files. To list all
licenses: `npx license-checker --summary` (optional, not a project dependency).
