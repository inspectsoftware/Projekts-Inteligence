import { useMemo } from 'react'
import { TV_CHANNELS } from '../../../shared/media/tv'
import { t } from '../../i18n'
import { useFeed } from '../../runtime/useFeed'
import { useFeeds } from '../../state/feeds'
import { CountryPicker } from '../kit'
import { ChannelRail } from './tv/ChannelRail'
import { Stage } from './tv/Stage'
import { useTv } from './tv/store'

const TV_OPTIONS = [
  { id: 'LV', label: 'LV', hint: t('Latvia') },
  { id: 'LT', label: 'LT', hint: t('Lithuania') },
  { id: 'EE', label: 'EE', hint: t('Estonia') },
  { id: 'INT', label: t('World'), hint: t('International') },
] as const

/**
 * Live television and official streams from the region's broadcasters: the channels by country,
 * and one player. Nothing of a third party loads until a channel is asked for, and closing the
 * window takes the player away with it.
 */
export function TvWindow() {
  const payload = useFeed('tv', 'tv')
  const failed = useFeeds((s) => s.feeds.tv?.status === 'error')
  const channelId = useTv((s) => s.channelId)
  const countries = useTv((s) => s.countries)
  const setCountries = useTv((s) => s.setCountries)
  const lookups = useMemo(() => new Map(payload?.channels.map((now) => [now.id, now] as const)), [payload])
  // A channel remembered from an earlier visit may have left the list since.
  const channel = TV_CHANNELS.find((candidate) => candidate.id === channelId)

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* The countries above both, so the list is never too narrow for them. */}
      <div className="shrink-0 border-b border-line p-2">
        <CountryPicker label={t('Country')} value={countries} options={TV_OPTIONS} allHint={t('Channels of every country')} onChange={setCountries} />
      </div>
      {/* Rail and picture side by side, except in the sheet of a phone held upright, where the picture
          sits on top of the rail. Sideways that sheet is too low to stack them: the rail would be left a single row. */}
      <div className="flex min-h-0 flex-1 max-md:portrait:flex-col">
        {channel ? (
          <section aria-label={channel.name} className="flex min-w-0 flex-1 flex-col max-md:portrait:flex-none">
            <Stage channel={channel} now={lookups.get(channel.id)} waiting={!payload && !failed} />
          </section>
        ) : (
          <p className="grid flex-1 place-items-center p-3 text-[10px] tracking-[0.2em] text-fg-mute uppercase max-md:portrait:hidden">{t('Choose a channel')}</p>
        )}
        <ChannelRail lookups={lookups} selected={channel?.id} countries={countries} />
      </div>
    </div>
  )
}
