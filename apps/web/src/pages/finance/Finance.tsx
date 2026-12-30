import { usePath } from '../../router';
import { PageHeader, SubTabs } from '../../components/ui';
import { EnvelopesTab } from './Envelopes';
import { JournalTab } from './Journal';
import { AccountsTab } from './Accounts';
import { ReconcileTab } from './Reconcile';
import { PlannedTab } from './Planned';
import { ReceiptsTab } from './Receipts';
import { BadgeTab } from './Badge';

export function FinancePage() {
  const path = usePath();
  let body;
  if (path.startsWith('/finances/journal')) body = <JournalTab />;
  else if (path.startsWith('/finances/comptes')) body = <AccountsTab />;
  else if (path.startsWith('/finances/rapprochement')) body = <ReconcileTab />;
  else if (path.startsWith('/finances/paiements')) body = <PlannedTab />;
  else if (path.startsWith('/finances/tickets')) body = <ReceiptsTab />;
  else if (path.startsWith('/finances/badge')) body = <BadgeTab />;
  else body = <EnvelopesTab />;
  return (
    <div className="page">
      <PageHeader title="Finances" />
      <SubTabs items={[
        { to: '/finances', label: 'Enveloppes', exact: true },
        { to: '/finances/journal', label: 'Grand journal' },
        { to: '/finances/comptes', label: 'Comptes' },
        { to: '/finances/rapprochement', label: 'Rapprochement' },
        { to: '/finances/paiements', label: 'Paiements planifiés' },
        { to: '/finances/tickets', label: 'Tickets' },
        { to: '/finances/badge', label: 'Badge' },
      ]} />
      {body}
    </div>
  );
}
