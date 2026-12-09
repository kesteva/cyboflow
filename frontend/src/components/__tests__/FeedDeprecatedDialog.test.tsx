import '@testing-library/jest-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FeedDeprecationNotice } from '../../../../shared/types/updater';
import { FeedDeprecatedDialog } from '../FeedDeprecatedDialog';

const openExternal = vi.fn().mockResolvedValue(undefined);
const notice: FeedDeprecationNotice = { before: '0.6.0', downloadUrl: 'https://cyboflow.com/download' };
const SECOND = /Download the latest version from the Cyboflow website and install it over this one/;

beforeEach(() => {
  openExternal.mockClear();
  Object.defineProperty(window, 'electronAPI', { writable: true, value: { openExternal } });
});

function renderDialog(
  n: FeedDeprecationNotice,
  version = '0.5.1',
  onClose = vi.fn(),
  onCheckAgain = vi.fn(),
  checking = false,
) {
  render(
    <FeedDeprecatedDialog
      isOpen
      onClose={onClose}
      notice={n}
      currentVersion={version}
      onCheckAgain={onCheckAgain}
      checking={checking}
    />,
  );
  return onClose;
}

describe('FeedDeprecatedDialog', () => {
  it('shows the default copy with the version', () => {
    renderDialog(notice);
    expect(screen.getByText("This version can't update itself")).toBeInTheDocument();
    expect(screen.getByText('Automatic updates no longer work for Cyboflow 0.5.1.')).toBeInTheDocument();
    expect(screen.getByText(SECOND)).toBeInTheDocument();
  });

  it('omits the version gracefully when empty', () => {
    renderDialog(notice, '');
    expect(screen.getByText('Automatic updates no longer work for this version of Cyboflow.')).toBeInTheDocument();
  });

  it('a custom message replaces only the first paragraph', () => {
    renderDialog({ ...notice, message: 'Signing changed.' });
    expect(screen.getByText('Signing changed.')).toBeInTheDocument();
    expect(screen.queryByText(/Automatic updates no longer work/)).not.toBeInTheDocument();
    expect(screen.getByText(SECOND)).toBeInTheDocument();
  });

  it('renders the message as plain text', () => {
    renderDialog({ ...notice, message: '<b>bold</b>' });
    expect(screen.getByText('<b>bold</b>')).toBeInTheDocument();
  });

  it('the primary button opens the download URL and closes', () => {
    const onClose = renderDialog(notice);
    fireEvent.click(screen.getByText('Download latest version'));
    expect(openExternal).toHaveBeenCalledWith('https://cyboflow.com/download');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Later closes without opening anything', () => {
    const onClose = renderDialog(notice);
    fireEvent.click(screen.getByText('Later'));
    expect(openExternal).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Check again calls onCheckAgain and does not close', () => {
    const onClose = vi.fn();
    const onCheckAgain = vi.fn();
    renderDialog(notice, '0.5.1', onClose, onCheckAgain);
    fireEvent.click(screen.getByText('Check again'));
    expect(onCheckAgain).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('Check again is disabled and reads Checking… while checking', () => {
    renderDialog(notice, '0.5.1', vi.fn(), vi.fn(), true);
    expect(screen.getByText('Checking…').closest('button')).toBeDisabled();
    expect(screen.queryByText('Check again')).not.toBeInTheDocument();
  });
});
