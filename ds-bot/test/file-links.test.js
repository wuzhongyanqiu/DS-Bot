import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeLocalFileLinks } from '../src/client/file-links.js'

test('normalizes local file URLs and bare spaces for the host Markdown renderer', () => {
  const links = [
    ['[报告](file:///Users/u/项目%20记录.html#L10-L20)', '[报告](</Users/u/项目%20记录.html#L10-L20>)'],
    ['[报告](<file://localhost/Users/u/项目 记录.html> "报告")', '[报告](</Users/u/项目%20记录.html>)'],
    ['[源代码](/Users/u/项目 记录.txt#L10-L20)', '[源代码](</Users/u/项目%20记录.txt#L10-L20>)'],
    ['[报告 [甲]](file:///Users/u/报告(甲).html)', '[报告 [甲]](</Users/u/报告(甲).html>)'],
    ['[源代码](/Users/u/项目.txt#L10-L20)', '[源代码](/Users/u/项目.txt#L10-L20)'],
    ['[报告](</Users/u/项目 记录.html>)', '[报告](</Users/u/项目 记录.html>)'],
  ]
  for (const [input, expected] of links) assert.equal(normalizeLocalFileLinks(input), expected)
})

test('does not pass network file addresses, queries or malformed local paths to the opener', () => {
  const paths = ['file://some-server/Users/u/a', 'file:relative.txt', 'file:////some-server/share', '//example.com/file',
    '/%2Fsome-server/share', 'file:///Users/u/%00.txt', 'file:///Users/u/%5Cshare', '/Users/u/%zz', 'file:///Users/u/f?unsafe=1']
  for (const path of paths) assert.equal(normalizeLocalFileLinks(`[文件](${path})`), '[文件]()')
})

test('leaves other protocols to native sanitization and does not rewrite literal Markdown', () => {
  const literal = [
    '[网页](https://example.com/a)',
    '[脚本](javascript:alert%281%29)',
    '![图片](file:///Users/u/p.png)',
    '\\[文本](file:///Users/u/a.md)',
    '`[代码](file:///Users/u/a.md)`',
    '~~~md\n[围栏](file:///Users/u/a.md)\n~~~~',
    '```md\n[进行中的代码](file:///Users/u/a.md)',
  ]
  for (const text of literal) assert.equal(normalizeLocalFileLinks(text), text)
})
