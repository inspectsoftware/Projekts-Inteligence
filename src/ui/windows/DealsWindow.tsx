import { useDeals } from '../../state/deals'
import { DealForm } from './deals/DealForm'
import { DealList } from './deals/DealList'

/** Shop deals in the three countries that visitors add: the list and its search, or the form while a deal is being written. */
export function DealsWindow() {
  const draft = useDeals((s) => s.draft)
  // Keyed by the draft, so a new "Add a deal here" starts a fresh form.
  return draft ? <DealForm key={`${draft.place ?? ''}${draft.lon ?? ''}`} draft={draft} /> : <DealList />
}
