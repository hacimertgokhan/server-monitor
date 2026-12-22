import { describe, expect, it } from 'vitest'
import { DEFAULT_POLICY, evaluateCommand, exactRule } from './mcp'
import type { Policy } from './mcp'

const policy = (over: Partial<Policy> = {}): Policy => ({ ...DEFAULT_POLICY, ...over })
const decide = (cmd: string, over: Partial<Policy> = {}): string => evaluateCommand(cmd, policy(over)).decision

describe('read-only analyser: runs without asking', () => {
  const good = [
    `docker ps --format '{{.Names}} :: {{.Ports}}' | grep -E '0\\.0\\.0\\.0|:::'`,
    `docker logs --since 60m --tail 1500 app-1 2>&1 | grep -iE "easybill|403|forbidden" | tail -60`,
    `ss -ltn | grep -c ':4111 '`,
    `docker ps -a | grep web; docker images | head -4; uptime`,
    'docker exec web grep -n root Caddyfile',
    `docker exec web sh -c 'grep probe /traffic/access.log | tail -2' | cut -c1-1500`,
    `docker exec proxy netstat -tn 2>/dev/null | grep -E ':(80|443) ' | grep -v '::1' | head -15`,
    'cd /var/www/app && ls -la && tail -n 50 storage/app.log',
    'docker ps 2>/dev/null; uptime',
    `journalctl -u nginx -n 200 | awk '{print $1, $5}' | sort | uniq -c | sort -rn | head`,
    `sed -n '10,40p' /etc/nginx/nginx.conf`,
    `echo "exit $?"`,
    'uptime\ndf -h',
    'tail -n 5 /var/log/nginx/*.log',
    `find /var/www -maxdepth 2 -name '*.conf'`
  ]
  for (const c of good) it(c.slice(0, 90), () => expect(decide(c)).toBe('allow'))
})

describe('read-only analyser: still asks', () => {
  const ask = [
    // writes hidden in options of harmless programs
    'sort -o /etc/hosts /tmp/x',
    'sort -ro /etc/hosts /tmp/x',
    'sort --outp=/etc/hosts /tmp/x',
    'sort --compress-program=/tmp/x big',
    'uniq a /etc/hosts',
    'uniq - /etc/hosts',
    `sed -i 's/a/b/' /etc/hosts`,
    `sed 's/a/b/' -i /etc/hosts`,
    `sed 's/a/id/e' f`,
    `sed 's/a/b/w /etc/hosts' f`,
    `sed -n '1e id' f`,
    `awk 'BEGIN{system("id")}'`,
    `awk '{print > "/etc/hosts"}' f`,
    `awk 'BEGIN{"id" | getline x}'`,
    'awk -f /tmp/x.awk f',
    'find / -name x -delete',
    'find / -exec id {} +',
    'find / -name x -fprint /etc/hosts',
    // expansion tricks
    'sort {-o,/etc/hosts} f',
    'sort $OPTS f',
    'cat *',
    'echo "$(id)"',
    'cat $HOME/.bashrc',
    // secrets
    'cat /etc/shadow',
    'cat /app/.env',
    'cat /app/.env.production | head',
    'cat /etc/sh*',
    'cd /etc && cat shadow',
    'grep x /root/.ssh/id_ed25519',
    'cat /proc/1/environ',
    'docker exec web cat .env',
    'docker exec web env',
    'grep -rn password /',
    `jq -n env`,
    // containers and shells
    'docker exec -e A=b web ls',
    'docker exec web node -e "1"',
    `docker exec web sh -c 'touch /x'`,
    `docker exec web sh -c 'ls > /x'`,
    `docker exec web sh -c 'ls; touch /x'`,
    'docker exec web sh /x.sh',
    'docker restart web',
    'docker network create x',
    'systemctl restart nginx',
    'pm2 restart api',
    'sh -c "sh -c \\"sh -c \\\\\\"sh -c ls\\\\\\"\\""',
    // everything else
    'curl http://127.0.0.1/',
    'PATH=/tmp ls | cat',
    'constructor',
    'date -s 2020-01-01 | cat',
    'xargs rm'
  ]
  for (const c of ask) it(c, () => expect(decide(c)).toBe('ask'))
})

describe('analyser and policy', () => {
  it('can be switched off, and never applies to the strict allow list mode', () => {
    expect(decide('cat /etc/hosts')).toBe('allow')
    expect(decide('cat /etc/hosts', { smartReadOnly: false })).toBe('ask')
    expect(decide('cat /etc/hosts', { mode: 'whitelist' })).toBe('deny')
    expect(decide('ls | head', { allowChaining: false })).toBe('ask')
  })

  it('does not outrank the deny list', () => {
    expect(decide('cat /var/log/x | grep y', { deny: ['cat /var/log'] })).toBe('deny')
  })

  it('says which part needs approval', () => {
    expect(evaluateCommand('uptime; docker restart web', policy()).detail).toBe('docker restart web')
    expect(evaluateCommand('ls > /tmp/x', policy()).detail).toBe('redirection')
  })

  it('is not fooled by quotes inside comments', () => {
    const hidden = "ls # '\ntouch /tmp/x\n#'"
    expect(decide(hidden)).toBe('ask')
    expect(decide(hidden, { mode: 'whitelist' })).toBe('deny')
    expect(decide("ls;# '\ntouch /tmp/x\n#'")).toBe('ask')
    expect(decide('echo a#b')).toBe('allow')
  })
})

describe('exactRule', () => {
  it('allows exactly the approved command', () => {
    const cmd = 'curl -s http://127.0.0.1:3000/health?x=[1]'
    const rule = exactRule(cmd)
    expect(rule).not.toBeNull()
    const over = { allow: [rule as string] }
    expect(decide(cmd, over)).toBe('allow')
    expect(decide(`${cmd} -o /etc/hosts`, over)).toBe('ask')
    expect(decide('curl -s http://127a0.0.1:3000/health?x=[1]', over)).toBe('ask')
  })
  it('is not offered for compound commands', () => {
    for (const c of ['a; b', 'a | b', 'a > b', 'a $(b)', 'cat ../x', 'x'.repeat(400)]) expect(exactRule(c), c).toBeNull()
  })
})
