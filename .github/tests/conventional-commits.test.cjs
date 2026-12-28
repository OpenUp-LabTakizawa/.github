const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

const workflow = fs.readFileSync(
  process.env.WORKFLOW || path.join(__dirname, '../workflows/conventional-commits.yml'), 'utf8',
);
const script = workflow.match(/      - name: 💬 Comment on the pull request[\s\S]*?          script: \|\n([\s\S]+?)\n\n      - name:/)[1]
  .split('\n').map(line => line.slice(12)).join('\n');
const execute = new (Object.getPrototypeOf(async function () {}).constructor)(
  'github', 'context', 'require', 'process', script,
);
const marker = '<!-- conventional-commit-check -->';
const bot = { login: 'github-actions[bot]', type: 'Bot' };
const previous = { id: 80, user: bot, body: `old result\n${marker}` };
const pull = { number: 42, state: 'open', title: 'fix: title', head: { sha: 'current-head' }, user: { login: 'contributor' } };

async function run({
  comments = [], titleOK = 'true', commitsOK = 'true', current = pull,
} = {}) {
  const operations = [];
  const listComments = async () => ({ data: comments.slice(0, 30) });
  const github = {
    paginate: async (method, params) => {
      assert.equal(method, listComments);
      assert.equal(params.issue_number, 42);
      return comments;
    },
    rest: {
      pulls: { get: async params => {
        assert.equal(params.pull_number, 42);
        return { data: current };
      } },
      issues: {
        listComments,
        createComment: async params => operations.push(['create', params.issue_number, params.body]),
        updateComment: async params => operations.push(['update', params.comment_id, params.body]),
      },
    },
  };
  const context = { repo: { owner: 'example', repo: 'project' },
    issue: { number: 42 }, payload: { pull_request: pull } };
  await execute(github, context, () => ({
    existsSync: () => true,
    readFileSync: () => 'mock lint log',
  }), { env: { COMMITS_OK: commitsOK, TITLE_OK: titleOK, RUN_URL: 'https://example.test/run' } });
  return operations;
}

test('creates a failure comment only when either check fails', async () => {
  assert.deepEqual(await run(), []);
  const operations = await run({ titleOK: 'false' });
  assert.equal(operations[0][0], 'create');
  assert.match(operations[0][2], /Pull request title/);
  assert.match(operations[0][2], /conventional-commit-check/);
});
test('updates a preceding failure even after the first comment page', async () => {
  const unrelated = Array.from({ length: 35 }, (_, id) => ({ id, user: bot, body: 'other' }));
  const operations = await run({ comments: [...unrelated, previous] });
  assert.equal(operations[0][0], 'update');
  assert.equal(operations[0][1], 80);
  assert.match(operations[0][2], /check passed/);
});
test('does not edit other bot or user comments', async () => {
  assert.deepEqual(await run({ comments: [
    { ...previous, user: { login: 'other[bot]', type: 'Bot' } },
    { ...previous, user: { login: 'human', type: 'User' } },
  ] }), []);
});
test('does not replace existing results if either outcome is missing', async () => {
  assert.deepEqual(await run({ comments: [previous], commitsOK: '' }), []);
  assert.deepEqual(await run({ comments: [previous], titleOK: '' }), []);
});
test('leaves current comments untouched if PR head, title or state has changed', async () => {
  for (const current of [
    { ...pull, head: { sha: 'new-head' } },
    { ...pull, title: 'feat: new title' },
    { ...pull, state: 'closed' },
  ]) assert.deepEqual(await run({ comments: [previous], current, titleOK: 'false' }), []);
});

const commitScript = workflow.match(/      - name: 👀 Validate the pull request commits[\s\S]*?        run: \|\n([\s\S]+?)\n\n      - name:/)[1]
  .split('\n').map(line => line.slice(10)).join('\n');
function lintCommits({ messages, fetchStatus = 0, expected = messages.length }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conventional-commits-'));
  try {
    const mockMessages = messages.map(message => Buffer.from(message).toString('base64')).join('\n');
    const commands = `
gh() { printf '%s' "$MOCK_MESSAGES"; if [ -n "$MOCK_MESSAGES" ]; then printf '\\n'; fi; return "$FETCH_STATUS"; }
bun() { message=$(cat); case "$message" in fix:*|feat:*) return 0;; *) printf '%s\\n' "Invalid message"; return 1;; esac; }
`;
    const output = path.join(dir, 'output');
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', commands + commitScript], {
      cwd: dir, encoding: 'utf8', env: {
        ...process.env, GITHUB_OUTPUT: output, MOCK_MESSAGES: mockMessages,
        FETCH_STATUS: String(fetchStatus), PR_COMMITS: String(expected),
        PR_NUMBER: '42', REPO: 'example/project',
      },
    });
    const status = fs.existsSync(output) ? fs.readFileSync(output, 'utf8') : '';
    return { exit: result.status, status };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('all successfully retrieved valid messages pass', () => {
  assert.deepEqual(lintCommits({ messages: ['fix: alpha', 'feat: beta'] }),
    { exit: 0, status: 'is_success=true\n' });
});
test('any invalid message fails the logical check', () => {
  assert.deepEqual(lintCommits({ messages: ['fix: alpha', 'invalid', 'feat: beta'] }),
    { exit: 0, status: 'is_success=false\n' });
});
test('a total or partial GitHub API failure cannot pass', () => {
  for (const messages of [[], ['fix: alpha']]) {
    const result = lintCommits({ messages, fetchStatus: 1, expected: 2 });
    assert.notEqual(result.exit, 0);
    assert.doesNotMatch(result.status, /is_success=true/);
  }
});
test('an empty or incomplete commit listing cannot pass', () => {
  for (const messages of [[], ['fix: alpha']]) {
    const result = lintCommits({ messages, expected: 2 });
    assert.notEqual(result.exit, 0);
    assert.doesNotMatch(result.status, /is_success=true/);
  }
});
