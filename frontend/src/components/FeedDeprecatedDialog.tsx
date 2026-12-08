import { AlertTriangle } from 'lucide-react';
import type { FeedDeprecationNotice } from '../../../shared/types/updater';
import { openFeedDownloadPage } from '../hooks/useUpdater';
import { Modal, ModalHeader, ModalBody, ModalFooter } from './ui/Modal';
import { Button } from './ui/Button';

interface FeedDeprecatedDialogProps {
  isOpen: boolean;
  onClose: () => void;
  notice: FeedDeprecationNotice;
  currentVersion: string;
}

/**
 * Shown when the update feed can no longer update this install (e.g. a signing
 * change). The only way forward is a manual download from the website.
 * `notice.message` comes from a remote file, so it is rendered as plain text.
 */
export function FeedDeprecatedDialog({ isOpen, onClose, notice, currentVersion }: FeedDeprecatedDialogProps) {
  const intro =
    notice.message ??
    (currentVersion
      ? `Automatic updates no longer work for Cyboflow ${currentVersion}.`
      : 'Automatic updates no longer work for this version of Cyboflow.');

  return (
    <Modal isOpen={isOpen} onClose={onClose} size="sm">
      <ModalHeader
        icon={<AlertTriangle className="w-5 h-5 text-status-warning" />}
        title="This version can't update itself"
      />
      <ModalBody className="space-y-3 text-sm text-text-secondary">
        <p className="whitespace-pre-line">{intro}</p>
        <p>
          Download the latest version from the Cyboflow website and install it over this one. Your projects,
          sessions and settings stay where they are.
        </p>
      </ModalBody>
      <ModalFooter>
        <Button variant="secondary" onClick={onClose}>
          Later
        </Button>
        <Button
          variant="primary"
          onClick={() => {
            openFeedDownloadPage(notice);
            onClose();
          }}
        >
          Download latest version
        </Button>
      </ModalFooter>
    </Modal>
  );
}
