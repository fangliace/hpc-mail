import { useEffect, useState } from 'react';
import type { AdminUser } from '@hpc-mail/shared';
import { adminApi } from '@/api/resources';
import { Button } from '@/components/ui/button';
import { CopyButton } from '@/components/ui/copy-button';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from '@/components/ui/dialog';

/** 按目标挂载，关闭即卸载；密码仅留在弹窗状态中，不进入共享查询缓存。 */
export function ViewPasswordDialog({ target, onClose }: { target: Pick<AdminUser, 'id' | 'username'>; onClose: () => void }) {
  const [result, setResult] = useState<{ password: string | null } | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setResult(null);
    setFailed(false);
    void adminApi.revealUserPassword(target.id, controller.signal).then(
      (value) => { if (!controller.signal.aborted) setResult(value); },
      () => { if (!controller.signal.aborted) setFailed(true); },
    );
    return () => controller.abort();
  }, [target.id, attempt]);

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader title="查看密码" description={`用户 ${target.username} 的登录密码`} />
        <DialogBody className="flex flex-col gap-3">
          {failed ? (
            <div className="flex items-center justify-between gap-3">
              <p role="alert" className="text-sm text-critical">读取失败，请重试。</p>
              <Button variant="secondary" onClick={() => setAttempt((value) => value + 1)}>重试</Button>
            </div>
          ) : result === null ? (
            <p role="status" className="text-sm text-ink-secondary">正在读取密码…</p>
          ) : result.password === null ? (
            <p className="text-sm text-ink-secondary">该账号尚未保存明文密码，需重置密码后查看。</p>
          ) : (
            <div className="flex items-center gap-2 rounded-md border border-line bg-canvas px-3 py-2">
              <code className="min-w-0 flex-1 whitespace-pre-wrap break-all font-mono text-sm text-ink">{result.password}</code>
              <CopyButton value={result.password} size="sm" />
            </div>
          )}
        </DialogBody>
        <DialogFooter><Button variant="secondary" onClick={onClose}>关闭</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
