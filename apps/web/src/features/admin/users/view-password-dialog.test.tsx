import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ViewPasswordDialog } from './view-password-dialog';

const mocks = vi.hoisted(() => ({ reveal: vi.fn(), copy: vi.fn() }));
vi.mock('@/api/resources', () => ({ adminApi: { revealUserPassword: mocks.reveal } }));
vi.mock('@/components/ui/toast', () => ({ toast: vi.fn() }));
const alice = { id: 1, username: 'alice' };

beforeEach(() => {
  mocks.reveal.mockReset();
  mocks.copy.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: mocks.copy } });
});

describe('ViewPasswordDialog', () => {
  it('loads on demand and copies the returned password', async () => {
    mocks.reveal.mockResolvedValue({ password: 'synthetic-password' });
    render(<ViewPasswordDialog target={alice} onClose={() => {}} />);
    expect(await screen.findByText('synthetic-password')).toBeInTheDocument();
    expect(mocks.reveal).toHaveBeenCalledWith(1, expect.any(AbortSignal));
    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    await waitFor(() => expect(mocks.copy).toHaveBeenCalledWith('synthetic-password'));
  });

  it('explains how to handle legacy accounts without offering to copy an empty password', async () => {
    mocks.reveal.mockResolvedValue({ password: null });
    render(<ViewPasswordDialog target={alice} onClose={() => {}} />);
    expect(await screen.findByText('该账号尚未保存明文密码，需重置密码后查看。')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '复制' })).not.toBeInTheDocument();
  });

  it('allows retry after a failed request', async () => {
    mocks.reveal.mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce({ password: 'retry-password' });
    render(<ViewPasswordDialog target={alice} onClose={() => {}} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('读取失败');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('retry-password')).toBeInTheDocument();
  });

  it('aborts on close and ignores a late result after opening another user', async () => {
    let resolve!: (value: { password: string }) => void;
    mocks.reveal.mockReturnValueOnce(new Promise((done) => { resolve = done; }))
      .mockResolvedValueOnce({ password: 'bob-password' });
    const view = render(<ViewPasswordDialog key={1} target={alice} onClose={() => view.rerender(<></>)} />);
    const signal = mocks.reveal.mock.calls[0]![1] as AbortSignal;
    fireEvent.click(screen.getByText('关闭', { selector: 'button' }));
    expect(signal.aborted).toBe(true);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    view.rerender(<ViewPasswordDialog key={2} target={{ id: 2, username: 'bob' }} onClose={() => {}} />);
    expect(await screen.findByText('bob-password')).toBeInTheDocument();
    await act(async () => resolve({ password: 'late-alice-password' }));
    expect(screen.queryByText('late-alice-password')).not.toBeInTheDocument();
    expect(screen.getByText('bob-password')).toBeInTheDocument();
  });

  it('fetches a fresh value when reopened instead of retaining the earlier password', async () => {
    mocks.reveal.mockResolvedValueOnce({ password: 'old-password' }).mockResolvedValueOnce({ password: 'new-password' });
    const view = render(<ViewPasswordDialog target={alice} onClose={() => {}} />);
    expect(await screen.findByText('old-password')).toBeInTheDocument();
    view.rerender(<></>);
    expect(screen.queryByText('old-password')).not.toBeInTheDocument();
    view.rerender(<ViewPasswordDialog target={alice} onClose={() => {}} />);
    expect(await screen.findByText('new-password')).toBeInTheDocument();
    expect(mocks.reveal).toHaveBeenCalledTimes(2);
  });
});
