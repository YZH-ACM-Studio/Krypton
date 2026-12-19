import { MessagesPanel } from './messages';
import { UserAccountShell } from './user-account-shell';

export function UserMessagesPage() {
  return (
    <UserAccountShell isMessages>
      <MessagesPanel />
    </UserAccountShell>
  );
}
