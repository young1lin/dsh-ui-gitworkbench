import { describe, expect, it } from 'vitest'

import { buildDirTree } from '../src/client/dir-tree.ts'
import { ancestorsOf, isIgnoredPath, mergePaths, rootFiles, searchRows, splitIgnored, treeRows, type FileRows } from '../src/client/file-rows.ts'

const PATHS = [
  'package.json',
  'README.md',
  'src/index.ts',
  'src/client/index.ts',
  'src/client/themes.ts',
  'tests/themes.test.ts',
]

const collect = (rows: FileRows) => rows.slice(0, rows.length)
const rows = (expanded: string[]) => collect(treeRows(buildDirTree(PATHS), rootFiles(PATHS), new Set(expanded)))
const shown = (expanded: string[]) => rows(expanded).map(row => `${row.depth}:${row.kind}:${row.path}`)

describe('rootFiles', () => {
  it('picks the files that live on no directory', () => {
    // buildDirTree drops these — it returns the root's CHILDREN, and a
    // root-level file is not a child directory. A browser that cannot open
    // package.json is not a browser, so they are recovered here.
    // Sorted with localeCompare, like dir-tree's own siblings: p before R.
    expect(rootFiles(PATHS)).toEqual(['package.json', 'README.md'])
  })

  it('sorts by name and ignores nested paths', () => {
    expect(rootFiles(['b.txt', 'a/deep.txt', 'a.txt'])).toEqual(['a.txt', 'b.txt'])
  })

  it('answers empty for a repo whose files all live in directories', () => {
    expect(rootFiles(['src/a.ts'])).toEqual([])
  })
})

describe('treeRows', () => {
  it('shows only top-level directories and root files when nothing is expanded', () => {
    expect(shown([])).toEqual([
      '0:dir:src',
      '0:dir:tests',
      '0:file:package.json',
      '0:file:README.md',
    ])
  })

  it('puts directories above files at every level', () => {
    // src has both a subdirectory and a file; the subdirectory reads first.
    const out = shown(['src'])
    expect(out.indexOf('1:dir:src/client')).toBeLessThan(out.indexOf('1:file:src/index.ts'))
  })

  it('reveals a directory contents only while it is expanded', () => {
    expect(shown([])).not.toContain('1:file:src/index.ts')
    expect(shown(['src'])).toContain('1:file:src/index.ts')
  })

  it('nests deeper directories one level further in', () => {
    const out = rows(['src', 'src/client'])
    const deep = out.find(row => row.path === 'src/client/themes.ts')
    expect(deep?.depth).toBe(2)
  })

  it('does not open a nested directory just because its parent is open', () => {
    expect(shown(['src'])).not.toContain('2:file:src/client/themes.ts')
  })

  it('keeps a collapsed child out even when the child itself is in the set', () => {
    // The child is expanded but its parent is not, so nothing of it shows —
    // expansion is only meaningful along a visible path.
    expect(shown(['src/client'])).toEqual([
      '0:dir:src',
      '0:dir:tests',
      '0:file:package.json',
      '0:file:README.md',
    ])
  })

  it('reports a directory own open flag', () => {
    const closed = rows([]).find(row => row.path === 'src')
    const open = rows(['src']).find(row => row.path === 'src')
    expect(closed?.open).toBe(false)
    expect(open?.open).toBe(true)
  })

  it('names a row by its last segment, not its whole path', () => {
    const row = rows(['src', 'src/client']).find(entry => entry.path === 'src/client/themes.ts')
    expect(row?.name).toBe('themes.ts')
  })

  it('answers empty for an empty repository', () => {
    expect(collect(treeRows([], [], new Set()))).toEqual([])
  })
})

describe('ancestorsOf', () => {
  it('lists every directory on the way down, outermost first', () => {
    expect(ancestorsOf('src/client/themes.ts')).toEqual(['src', 'src/client'])
  })

  it('answers empty for a root-level file', () => {
    expect(ancestorsOf('package.json')).toEqual([])
  })

  it('expands the path to a file when fed to treeRows', () => {
    // What "open this file" does to the tree: every directory above it opens,
    // and nothing else does.
    const out = shown(ancestorsOf('src/client/themes.ts'))
    expect(out).toContain('2:file:src/client/themes.ts')
    expect(out).not.toContain('1:file:tests/themes.test.ts')
  })
})

describe('searchRows', () => {
  const search = (query: string) => collect(searchRows(PATHS, query).scan(PATHS.length)!)

  it('answers file rows only', () => {
    // The filter popover lists directories too because a directory is a
    // tickable pathspec there. Here a row is something to OPEN, and a
    // directory does not open.
    const out = search('client')
    expect(out.every(row => row.kind === 'file')).toBe(true)
    expect(out.map(row => row.path)).toContain('src/client/themes.ts')
  })

  it('matches anywhere in the path, case-insensitively', () => {
    expect(search('THEMES').map(row => row.path))
      .toEqual(['src/client/themes.ts', 'tests/themes.test.ts'])
  })

  it('renders a hit with its whole path as the name', () => {
    // A flat list of bare filenames cannot be told apart — two themes.ts here.
    expect(search('themes')[0]?.name).toBe('src/client/themes.ts')
  })

  it('answers empty for blank search text', () => {
    expect(search('   ')).toEqual([])
  })

  it('reads one batch at a time, including sparse matches after the 300th hit', () => {
    const paths = Array.from({ length: 1200 }, (_, i) => `src/f${i}.${i % 2 ? 'ts' : 'md'}`)
    let reads = 0
    const scan = searchRows(new Proxy(paths, {
      get(target, key, receiver) {
        if (/^\d+$/.test(String(key))) reads++
        return Reflect.get(target, key, receiver)
      },
    }), ' .Ts ')
    expect(reads).toBe(0)
    expect(scan.scan(700)).toBeUndefined()
    expect(reads).toBe(700)
    const matches = scan.scan(700)!
    expect(matches.length).toBe(600)
    expect(matches.slice(599, 600)).toEqual([{ kind: 'file', path: 'src/f1199.ts', name: 'src/f1199.ts', depth: 0, open: false }])
  })

  it('keeps every row at depth zero', () => {
    expect(search('themes').every(row => row.depth === 0)).toBe(true)
  })
})

describe('mergePaths', () => {
  it('adds a file that exists on disk but not in HEAD', () => {
    // repoTree is ls-tree HEAD, so a file written five minutes ago is missing
    // from it — and a browser that cannot open it reads as broken.
    expect(mergePaths(['src/a.ts'], ['src/new.ts'])).toEqual(['src/a.ts', 'src/new.ts'])
  })

  it('does not list a path twice when it is in both', () => {
    expect(mergePaths(['src/a.ts'], ['src/a.ts'])).toEqual(['src/a.ts'])
  })

  it('sorts the union, so the tree does not depend on which list won', () => {
    expect(mergePaths(['z.ts', 'm.ts'], ['a.ts'])).toEqual(['a.ts', 'm.ts', 'z.ts'])
  })

  it('ignores empty entries', () => {
    expect(mergePaths(['a.ts'], [''])).toEqual(['a.ts'])
  })

  it('answers the tracked list when there is nothing extra', () => {
    expect(mergePaths(['a.ts', 'b.ts'], [])).toEqual(['a.ts', 'b.ts'])
  })
})

describe('treeRows windows', () => {
  const wide = Array.from({ length: 250 }, (_, i) => `gen/f${String(i).padStart(3, '0')}.ts`)

  it('crosses the boundary from a directory to the next expanded sibling', () => {
    const two = [...wide, ...wide.map(p => p.replace('gen/', 'other/'))]
    const list = treeRows(buildDirTree(two), [], new Set(['other', 'gen']))
    expect(list.length).toBe(502)
    expect(list.slice(250, 253).map(row => [row.path, row.depth, row.open])).toEqual([
      ['gen/f249.ts', 1, false], ['other', 0, true], ['other/f000.ts', 1, false],
    ])
  })

  it('expands only the exact path when distinct names have the same collation', () => {
    const names = ['caf\u00e9', 'cafe\u0301']
    const tree = buildDirTree(names.map(name => `${name}/item`))
    for (const name of names) {
      const list = treeRows(tree, [], new Set([name]))
      expect(collect(list).filter(row => row.kind === 'file').map(row => row.path)).toEqual([`${name}/item`])
    }
  })

  it('only reads the requested files from a wide root', () => {
    let reads = 0
    const roots = new Proxy(Array.from({ length: 6000 }, (_, i) => `r${i}.md`), {
      get(target, key, receiver) {
        if (/^\d+$/.test(String(key))) reads++
        return Reflect.get(target, key, receiver)
      },
    })
    const list = treeRows([], roots, new Set())
    expect(list.length).toBe(6000)
    expect(reads).toBe(0)
    expect(list.slice(5998, 6001).map(row => row.path)).toEqual(['r5998.md', 'r5999.md'])
    expect(reads).toBe(2)
  })

  it('opens the last of 6,000 subdirectories without walking all its siblings', () => {
    const paths = Array.from({ length: 6000 }, (_, i) => `wide/entry${String(i).padStart(5, '0')}/index.ts`)
    const wide = buildDirTree(paths)[0]!
    let reads = 0
    const children = new Proxy(wide.children, {
      get(target, key, receiver) {
        if (/^\d+$/.test(String(key))) reads++
        return Reflect.get(target, key, receiver)
      },
    })
    const list = treeRows([{ ...wide, children }], [], new Set(['wide', 'wide/entry05999']))
    expect(list.length).toBe(6002)
    expect(list.slice(5999, 6002).map(row => [row.path, row.depth, row.open])).toEqual([
      ['wide/entry05998', 1, false], ['wide/entry05999', 1, true], ['wide/entry05999/index.ts', 2, false],
    ])
    expect(reads).toBeLessThan(32)
  })

  it('keeps directories, nested files and direct files in the same sequence across all windows', () => {
    const paths = [
      ...Array.from({ length: 120 }, (_, i) => `top/both/sub${i}/x.ts`),
      ...Array.from({ length: 130 }, (_, i) => `top/both/file${i}.ts`),
    ]
    const open = new Set(['top', 'top/both', 'top/both/sub4', 'top/both/sub20', 'missing', 'top/gone'])
    const list = treeRows(buildDirTree(paths), ['root.md'], open)
    const joined = []
    for (let start = 0; start < list.length; start += 12) joined.push(...list.slice(start, start + 12))
    expect(joined).toHaveLength(255)
    expect(new Set(joined.map(row => row.path)).size).toBe(255)
    expect(joined[123]?.depth).toBe(2)
    expect(joined[124]?.path).toBe('top/both/file0.ts')
    expect(joined.at(-1)?.path).toBe('root.md')
  })
})

describe('splitIgnored', () => {
  it('tells files from collapsed directories by the trailing slash alone', () => {
    // The listing's only kind marker is the `/` git puts on a directory it
    // collapsed because a rule ignores it as a whole; an ignored FILE is
    // listed verbatim at any depth, as long as no rule swallowed its
    // directory. That is the whole difference between `application-local.yml`
    // being findable and `node_modules` staying one line.
    expect(splitIgnored([
      'application-local.yml',
      'node_modules/',
      'scripts/__pycache__/',
      'src/local-notes.md',
      '.env',
    ])).toEqual({
      files: ['application-local.yml', 'src/local-notes.md', '.env'],
      dirs: ['node_modules', 'scripts/__pycache__'],
    })
  })

  it('drops empty entries rather than inventing a directory from one', () => {
    expect(splitIgnored(['', 'ok.txt', ''])).toEqual({ files: ['ok.txt'], dirs: [] })
  })
})

describe('isIgnoredPath', () => {
  const { files, dirs } = splitIgnored(['application-local.yml', 'node_modules/', 'logs/'])

  it('marks an ignored file and a collapsed directory itself', () => {
    expect(isIgnoredPath('application-local.yml', new Set(files), new Set(dirs))).toBe(true)
    expect(isIgnoredPath('node_modules', new Set(files), new Set(dirs))).toBe(true)
  })

  it('marks everything under a collapsed directory: inheritance, not re-listing', () => {
    // Lazy children of an ignored directory are never re-checked against the
    // ignore rules — everything below the collapse is ignored by descent.
    expect(isIgnoredPath('node_modules/react/index.js', new Set(files), new Set(dirs))).toBe(true)
    expect(isIgnoredPath('logs/2026/app.log', new Set(files), new Set(dirs))).toBe(true)
  })

  it('leaves tracked and untracked paths alone', () => {
    expect(isIgnoredPath('src/index.ts', new Set(files), new Set(dirs))).toBe(false)
    expect(isIgnoredPath('new-file.txt', new Set(files), new Set(dirs))).toBe(false)
    // A directory that merely shares a prefix is not the directory.
    expect(isIgnoredPath('node_modules-old/config.yml', new Set(files), new Set(dirs))).toBe(false)
  })
})
