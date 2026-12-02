package com.rork.novastream.ui.vm

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.rork.novastream.data.local.AppSettings
import com.rork.novastream.data.local.CatalogUpdateInterval
import com.rork.novastream.data.local.DeviceIdentity
import com.rork.novastream.data.local.LicenseState
import com.rork.novastream.data.local.LicenseStore
import com.rork.novastream.data.local.SettingsStore
import com.rork.novastream.data.local.VideoFit
import com.rork.novastream.data.model.Catalog
import com.rork.novastream.data.model.EpgGuide
import com.rork.novastream.data.model.Episode
import com.rork.novastream.data.model.MediaDetails
import com.rork.novastream.data.model.MediaEntry
import com.rork.novastream.data.model.MediaKind
import com.rork.novastream.data.model.PlaylistAccount
import com.rork.novastream.data.model.Programme
import com.rork.novastream.data.model.ProviderInfo
import com.rork.novastream.data.model.StorageUsage
import com.rork.novastream.data.model.SortOption
import com.rork.novastream.data.model.SyncState
import com.rork.novastream.data.model.WatchProgress
import com.rork.novastream.data.net.DnsCheck
import com.rork.novastream.data.net.SpeedResult
import com.rork.novastream.data.parser.XmltvParser
import com.rork.novastream.data.remote.DEFAULT_STORE_URL
import com.rork.novastream.data.remote.LicenseApi
import com.rork.novastream.data.remote.LicenseCheck
import com.rork.novastream.data.repo.IptvRepository
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.TimeUnit

/** Playlists the website just added to or removed from this device, for a short notice. */
data class WebPlaylistEvent(
    val added: List<String> = emptyList(),
    val removed: List<String> = emptyList(),
    /** The website key was just used: the screen already shows a new one. */
    val keyUsed: Boolean = false,
    val stamp: Long = System.currentTimeMillis(),
)

data class CatalogQuery(
    val search: String = "",
    val sort: SortOption = SortOption.RECENTLY_ADDED,
    val year: Int? = null,
    val group: String? = null,
    val favoritesOnly: Boolean = false,
)

class AppViewModel(application: Application) : AndroidViewModel(application) {

    private val repository = IptvRepository(application)

    val accounts: StateFlow<List<PlaylistAccount>> = repository.accounts
    val activeAccountId: StateFlow<String?> = repository.activeAccountId
    val catalog: StateFlow<Catalog> = repository.catalog
    val syncState: StateFlow<SyncState> = repository.syncState
    val progress: StateFlow<List<WatchProgress>> = repository.progress
    val settings: StateFlow<AppSettings> = repository.settingsStore.settings
    val favorites: StateFlow<Set<String>> = repository.favorites
    val epg: StateFlow<EpgGuide> = repository.epg
    val epgState: StateFlow<SyncState> = repository.epgState

    /** Subscription end date and status of the active playlist, when the provider tells. */
    val providerInfo: StateFlow<ProviderInfo?> = repository.providerInfo

    /** True while the saved catalog is being read back at launch. */
    val catalogRestoring: StateFlow<Boolean> = repository.restoring

    /** True while a freshly downloaded catalog is still being written to disk. */
    val catalogSaving: StateFlow<Boolean> = repository.saving

    /** True while an unreadable saved catalog is being downloaded again on its own. */
    val catalogRecovering: StateFlow<Boolean> = repository.recovering

    val settingsStore: SettingsStore get() = repository.settingsStore
    val encryptionLabel: String get() = repository.secureStore.algorithmLabel

    private val licenseStore = LicenseStore(application, repository.secureStore)
    private val licenseApi = LicenseApi(application)

    /** Terms acceptance plus the trial/license state bound to this device. */
    val license: StateFlow<LicenseState> = licenseStore.state
    val deviceIdentity: DeviceIdentity get() = licenseStore.identity

    private val _storeUrl = MutableStateFlow(DEFAULT_STORE_URL)

    /** Address of the storefront customers are sent to, resolved from the server. */
    val storeUrl: StateFlow<String> = _storeUrl.asStateFlow()

    private val _startupChecking = MutableStateFlow(true)

    /**
     * True while the launch-time licence verification is still in flight. The UI
     * waits on it only when the cached answer would not already grant access, so a
     * purchase made minutes earlier unlocks the app without any user action.
     */
    val startupChecking: StateFlow<Boolean> = _startupChecking.asStateFlow()

    // Declared before init on purpose: init already starts the website sync,
    // and Kotlin initialises properties strictly in source order.
    private val _deviceKey = MutableStateFlow("")

    /**
     * Key typed on the website to manage this device; empty until the server
     * answers. It works once and lives five minutes, then the server draws a new one.
     */
    val deviceKey: StateFlow<String> = _deviceKey.asStateFlow()

    private val _deviceKeyExpiresAt = MutableStateFlow(0L)

    /** Local time at which [deviceKey] stops working; 0 while unknown. */
    val deviceKeyExpiresAt: StateFlow<Long> = _deviceKeyExpiresAt.asStateFlow()

    /** Last website opening seen, to tell the customer when the key was spent. */
    private var lastWebOpenAt: Long = -1L

    private val _webPlaylistEvent = MutableStateFlow<WebPlaylistEvent?>(null)

    /** Last change made from the website, shown once as a short notice. */
    val webPlaylistEvent: StateFlow<WebPlaylistEvent?> = _webPlaylistEvent.asStateFlow()

    private val webSyncMutex = Mutex()

    init {
        licenseStore.refresh()
        // Every launch asks the registry again: revoked and expired devices lock
        // themselves even if the local cache still looked healthy.
        viewModelScope.launch {
            withTimeoutOrNull(STARTUP_CHECK_TIMEOUT_MS) { verifyWithServer() }
            _startupChecking.value = false
        }
        viewModelScope.launch { _storeUrl.value = licenseApi.storeUrl() }
        syncWebPlaylists()
        // The saved catalog opens instantly; the scheduled refresh, if one is due,
        // then runs quietly behind it.
        viewModelScope.launch { repository.refreshAllIfDue() }
    }

    /**
     * Re-checks the update schedule, e.g. when the app returns to the foreground:
     * catalog when due, TV guide when it no longer covers today, subscription
     * details when they are a few hours old.
     */
    fun checkScheduledUpdate() {
        viewModelScope.launch { repository.refreshAllIfDue() }
        syncWebPlaylists()
    }

    fun consumeWebPlaylistEvent() {
        _webPlaylistEvent.value = null
    }

    /**
     * Asks the website what changed for this device: playlists sent from the
     * site are installed, the ones deleted there are removed here. A second
     * call confirms what was applied, so the server can forget the credentials
     * it was holding for delivery. Offline is harmless: it simply tries again
     * at the next launch, resume or change.
     */
    fun syncWebPlaylists() {
        if (webSyncMutex.isLocked) return
        viewModelScope.launch {
            webSyncMutex.withLock {
                val identity = licenseStore.identity
                val answer = licenseApi.syncDevice(identity.deviceId, identity.macAddress, accounts.value)
                    ?: return@withLock
                if (answer.key.isNotBlank()) {
                    _deviceKey.value = answer.key
                    _deviceKeyExpiresAt.value = answer.keyExpiresAtMs
                }
                val keyUsed = lastWebOpenAt >= 0L && answer.lastOpenAtMs > lastWebOpenAt
                lastWebOpenAt = answer.lastOpenAtMs
                if (answer.install.isEmpty() && answer.remove.isEmpty()) {
                    if (keyUsed) _webPlaylistEvent.value = WebPlaylistEvent(keyUsed = true)
                    return@withLock
                }

                val removedNames = mutableListOf<String>()
                var needsImport = false
                answer.remove.forEach { id ->
                    val name = accounts.value.firstOrNull { it.id == id }?.name ?: return@forEach
                    val wasActive = activeAccountId.value == id
                    val next = repository.detachAccount(id)
                    removedNames += name
                    if (wasActive && next != null) needsImport = true
                }

                val hadActive = activeAccountId.value != null
                val installed = repository.installRemoteAccounts(answer.install)
                _webPlaylistEvent.value = WebPlaylistEvent(
                    added = installed.map { it.name },
                    removed = removedNames,
                    keyUsed = keyUsed,
                )

                // Tell the site right away, so its page shows the new state.
                licenseApi.syncDevice(identity.deviceId, identity.macAddress, accounts.value)

                when {
                    !hadActive && installed.isNotEmpty() -> repository.switchAccount(installed.first().id)
                    needsImport -> {
                        repository.refreshActive()
                        repository.refreshEpg()
                    }
                }
            }
        }
    }

    fun setCatalogUpdateInterval(interval: CatalogUpdateInterval) {
        settingsStore.update { it.copy(catalogUpdateInterval = interval) }
        checkScheduledUpdate()
    }

    fun setAutoUpdateGuide(enabled: Boolean) {
        settingsStore.update { it.copy(autoUpdateGuide = enabled) }
    }

    /** Remembers the audio language, so the next episode starts in it too. */
    fun setAudioLanguage(language: String) {
        settingsStore.update { it.copy(audioLanguage = language) }
    }

    /** Remembers the subtitle language, or [com.rork.novastream.data.local.SUBTITLES_OFF]. */
    fun setSubtitleLanguage(language: String) {
        settingsStore.update { it.copy(subtitleLanguage = language) }
    }

    fun setVideoFit(fit: VideoFit) {
        settingsStore.update { it.copy(videoFit = fit) }
    }

    /** When the active catalog was last downloaded, or 0 when never. */
    fun lastCatalogSyncMs(): Long = activeAccount?.lastSyncEpochMs?.takeIf { it > 0L }
        ?: catalog.value.syncedAtEpochMs

    fun acceptTerms() = licenseStore.acceptTerms()

    /** Re-evaluates the trial clock, e.g. when the app returns to the foreground. */
    fun refreshLicense() {
        licenseStore.refresh()
        syncLicense()
    }

    private var syncing = false

    /**
     * Asks the registry whether this device is still allowed. A failed call is
     * never a verdict: the device keeps working until the grace window runs out.
     */
    fun syncLicense(force: Boolean = false) {
        if (syncing) return
        if (!force && !licenseStore.needsRemoteCheck()) return
        viewModelScope.launch { verifyWithServer() }
    }

    /**
     * Background re-check used while a lock screen is shown, so a licence sent
     * from the website (activation or transfer) unlocks the app on its own.
     * No spinner: the customer did not ask for it.
     */
    fun checkLicenseQuietly() {
        if (syncing) return
        viewModelScope.launch { verifyWithServer(showProgress = false) }
    }

    /** Single place where the registry is asked, guarded against overlapping calls. */
    private suspend fun verifyWithServer(showProgress: Boolean = true) {
        if (syncing) return
        syncing = true
        licenseStore.markAttempt()
        if (showProgress) licenseStore.setVerifying(true)
        try {
            val identity = licenseStore.identity
            val check = licenseApi.check(
                deviceId = identity.deviceId,
                mac = identity.macAddress,
                freshInstall = licenseStore.isFreshInstall,
            )
            when (check) {
                is LicenseCheck.Answered -> licenseStore.applyRemote(check.record)
                // Offline or server down: keep the last answer, grace window ticks.
                is LicenseCheck.Unavailable -> Unit
            }
        } finally {
            licenseStore.setVerifying(false)
            syncing = false
        }
    }

    private val _parentalUnlocked = MutableStateFlow(false)
    val parentalUnlocked: StateFlow<Boolean> = _parentalUnlocked.asStateFlow()

    // Every list opens on the provider's own order, the first chip of each page.
    private val _movieQuery = MutableStateFlow(CatalogQuery(sort = SortOption.PROVIDER_DEFAULT))
    val movieQuery: StateFlow<CatalogQuery> = _movieQuery.asStateFlow()

    private val _seriesQuery = MutableStateFlow(CatalogQuery(sort = SortOption.PROVIDER_DEFAULT))
    val seriesQuery: StateFlow<CatalogQuery> = _seriesQuery.asStateFlow()

    private val _liveQuery = MutableStateFlow(CatalogQuery(sort = SortOption.PROVIDER_DEFAULT))
    val liveQuery: StateFlow<CatalogQuery> = _liveQuery.asStateFlow()

    private val _episodes = MutableStateFlow<List<Episode>>(emptyList())
    val episodes: StateFlow<List<Episode>> = _episodes.asStateFlow()

    private val _episodesLoading = MutableStateFlow(false)
    val episodesLoading: StateFlow<Boolean> = _episodesLoading.asStateFlow()

    private val _details = MutableStateFlow<MediaDetails?>(null)

    /** Plot, genres and cast of the title currently open, when the provider has them. */
    val details: StateFlow<MediaDetails?> = _details.asStateFlow()

    private val _detailsLoading = MutableStateFlow(false)
    val detailsLoading: StateFlow<Boolean> = _detailsLoading.asStateFlow()

    private val _dnsCheck = MutableStateFlow<DnsCheck?>(null)
    val dnsCheck: StateFlow<DnsCheck?> = _dnsCheck.asStateFlow()

    private val _dnsChecking = MutableStateFlow(false)
    val dnsChecking: StateFlow<Boolean> = _dnsChecking.asStateFlow()

    private val _speedResult = MutableStateFlow<SpeedResult?>(null)
    val speedResult: StateFlow<SpeedResult?> = _speedResult.asStateFlow()

    private val _speedRunning = MutableStateFlow(false)
    val speedRunning: StateFlow<Boolean> = _speedRunning.asStateFlow()

    val activeAccount: PlaylistAccount?
        get() = repository.activeAccount

    fun entryById(id: String): MediaEntry? = catalog.value.entries.firstOrNull { it.id == id }

    /** Entries of a kind with parental blocking applied. */
    fun visibleEntries(kind: MediaKind): List<MediaEntry> {
        val current = settings.value
        val all = catalog.value.of(kind)
        if (!current.parentalEnabled || _parentalUnlocked.value) return all
        return all.filterNot { entry ->
            current.isGroupBlocked(kind, entry.group) ||
                entry.extraGroups.any { current.isGroupBlocked(kind, it) }
        }
    }

    /** Every category of one section, whatever the parental lock is hiding. */
    fun allGroupsOf(kind: MediaKind): List<String> = catalog.value.let { current ->
        current.orderedGroups(kind, current.of(kind))
    }

    /** Categories the parental lock lets through, in the provider's order. */
    fun visibleGroupsOf(kind: MediaKind): List<String> =
        catalog.value.orderedGroups(kind, visibleEntries(kind))

    /** How many categories of [kind] are currently behind the PIN. */
    fun blockedCountOf(kind: MediaKind): Int =
        settings.value.blockedGroupsOf(kind).count { group ->
            catalog.value.of(kind).any { it.group == group }
        }

    fun countOf(kind: MediaKind): Int = visibleEntries(kind).size

    /** How many visible titles each category of [kind] holds. */
    fun groupCountsOf(kind: MediaKind): Map<String, Int> =
        HashMap<String, Int>().also { counts ->
            visibleEntries(kind).forEach { entry ->
                counts.merge(entry.group, 1, Int::plus)
                entry.extraGroups.forEach { if (it != entry.group) counts.merge(it, 1, Int::plus) }
            }
        }

    fun favoriteEntries(): List<MediaEntry> {
        val ids = favorites.value
        if (ids.isEmpty()) return emptyList()
        val visibleIds = MediaKind.entries.flatMap { visibleEntries(it) }
        return visibleIds.filter { ids.contains(it.id) }
    }

    fun isFavorite(entryId: String): Boolean = favorites.value.contains(entryId)

    fun toggleFavorite(entryId: String) = repository.toggleFavorite(entryId)

    fun allGroups(): List<String> = catalog.value.entries
        .map { it.group }
        .distinct()
        .sorted()

    /** Total categories currently protected by the PIN, across every section. */
    fun blockedCount(): Int = MediaKind.entries.sumOf { blockedCountOf(it) }

    fun availableYears(kind: MediaKind): List<Int> = visibleEntries(kind)
        .mapNotNull { it.year }
        .distinct()
        .sortedDescending()
        .take(8)

    fun applyQuery(kind: MediaKind, query: CatalogQuery) {
        when (kind) {
            MediaKind.MOVIE -> _movieQuery.value = query
            MediaKind.SERIES -> _seriesQuery.value = query
            MediaKind.LIVE -> _liveQuery.value = query
        }
    }

    fun queryOf(kind: MediaKind): StateFlow<CatalogQuery> = when (kind) {
        MediaKind.MOVIE -> movieQuery
        MediaKind.SERIES -> seriesQuery
        MediaKind.LIVE -> liveQuery
    }

    fun filteredEntries(kind: MediaKind, query: CatalogQuery): List<MediaEntry> {
        val search = query.search.trim()
        val favoriteIds = favorites.value
        val filtered = visibleEntries(kind).asSequence()
            .filter { search.isEmpty() || it.title.contains(search, ignoreCase = true) }
            .filter { query.year == null || it.year == query.year }
            .filter { query.group == null || it.inGroup(query.group) }
            .filter { !query.favoritesOnly || favoriteIds.contains(it.id) }
            .toList()

        return when (query.sort) {
            SortOption.RECENTLY_ADDED -> filtered.sortedWith(
                compareByDescending<MediaEntry> { it.addedEpochMs }.thenBy { it.providerOrder }
            )
            SortOption.NAME_ASC -> filtered.sortedBy { it.title.lowercase() }
            SortOption.NAME_DESC -> filtered.sortedByDescending { it.title.lowercase() }
            SortOption.PROVIDER_DEFAULT -> filtered.sortedBy { it.providerOrder }
        }
    }

    fun related(entry: MediaEntry): List<MediaEntry> = visibleEntries(entry.kind)
        .filter { it.group == entry.group && it.id != entry.id }
        .take(12)

    /** Programmes of a live channel, matched by tvg-id first and by name as a fallback. */
    fun programmesFor(entry: MediaEntry): List<Programme> {
        val guide = epg.value
        if (guide.isEmpty) return emptyList()
        val direct = entry.tvgId?.lowercase()?.takeIf { guide.byChannel.containsKey(it) }
        val key = direct
            ?: guide.nameIndex[XmltvParser.normalizeName(entry.title)]
            ?: entry.tvgId?.let { guide.nameIndex[XmltvParser.normalizeName(it)] }
            ?: return emptyList()
        return guide.byChannel[key].orEmpty()
    }

    fun currentProgramme(entry: MediaEntry, nowMs: Long): Programme? =
        programmesFor(entry).firstOrNull { it.isOnAir(nowMs) }

    fun upcomingProgrammes(entry: MediaEntry, nowMs: Long): List<Programme> =
        programmesFor(entry).filter { it.stopEpochMs >= nowMs }

    fun addAccount(account: PlaylistAccount, onDone: (Result<PlaylistAccount>) -> Unit) {
        viewModelScope.launch {
            val result = repository.addAccount(account)
            onDone(result)
            if (result.isSuccess) syncWebPlaylists()
        }
    }

    fun switchAccount(accountId: String) {
        viewModelScope.launch { repository.switchAccount(accountId) }
    }

    fun removeAccount(accountId: String) {
        viewModelScope.launch {
            val next = repository.detachAccount(accountId)
            // The website list updates at once, before the next list downloads.
            syncWebPlaylists()
            next?.let {
                repository.refreshActive()
                repository.refreshEpg()
            }
        }
    }

    fun refresh() {
        viewModelScope.launch { repository.refreshActive() }
    }

    /**
     * Erases the saved list and downloads it again from the provider, so
     * channels added or removed on their side always show up here.
     */
    fun rebuildCatalog() {
        viewModelScope.launch { repository.rebuildActiveCatalog() }
    }

    fun refreshEpg() {
        viewModelScope.launch { repository.refreshEpg() }
    }

    fun updateEpgUrl(url: String) {
        activeAccount?.let { repository.updateEpgUrl(it.id, url) }
    }

    fun effectiveEpgUrl(): String = activeAccount?.let {
        // The address of a private host is never shown, not even inside a guide link.
        if (it.isPrivateHost) it.typeLabel else repository.effectiveEpgUrl(it)
    }.orEmpty()

    fun clearSyncState() = repository.clearSyncState()

    fun clearEpgState() = repository.clearEpgState()

    /**
     * Fetches the description of a title as its page opens. The old details are
     * cleared first so a film never shows the plot of the one opened before it.
     */
    fun loadDetails(entry: MediaEntry) {
        if (_details.value?.entryId != entry.id) _details.value = null
        if (entry.kind == MediaKind.LIVE) return
        viewModelScope.launch {
            _detailsLoading.value = true
            val loaded = repository.detailsOf(entry)
            if (loaded != null) _details.value = loaded
            _detailsLoading.value = false
        }
    }

    fun loadEpisodes(entry: MediaEntry) {
        if (entry.seriesId == null) {
            _episodes.value = emptyList()
            return
        }
        viewModelScope.launch {
            _episodesLoading.value = true
            _episodes.value = repository.episodesOf(entry)
            _episodesLoading.value = false
        }
    }

    /**
     * The channel [delta] steps away from [entryId] in the live list as the user
     * sees it, wrapping around at both ends so zapping never dead-ends. Returns
     * null when the channel is not part of the current live list.
     */
    fun channelNeighbour(entryId: String, delta: Int): MediaEntry? {
        val list = filteredEntries(MediaKind.LIVE, _liveQuery.value)
        if (list.size < 2) return null
        val index = list.indexOfFirst { it.id == entryId }
        if (index < 0) return null
        val target = ((index + delta) % list.size + list.size) % list.size
        return list.getOrNull(target)
    }

    /** The episode [delta] steps away from the one playing at [streamUrl]. */
    fun episodeNeighbour(streamUrl: String, delta: Int): Episode? {
        val list = _episodes.value
        val index = list.indexOfFirst { it.streamUrl == streamUrl }
        if (index < 0) return null
        return list.getOrNull(index + delta)
    }

    fun saveProgress(
        entry: MediaEntry,
        streamUrl: String,
        positionMs: Long,
        durationMs: Long,
        episode: Episode? = null,
    ) {
        repository.saveProgress(
            entry = entry,
            streamUrl = streamUrl,
            positionMs = positionMs,
            durationMs = durationMs,
            season = episode?.season ?: 0,
            episodeNumber = episode?.number ?: 0,
            episodeTitle = episode?.title,
        )
    }

    /** Everything still worth carrying on with, newest first. */
    fun inProgressEntries(): List<WatchProgress> = progress.value.filterNot { it.completed }

    /** The last thing watched of a title, finished or not. */
    fun lastWatched(entryId: String): WatchProgress? = repository.progressFor(entryId)

    /**
     * Where a series should carry on from: the episode left unfinished, or the
     * one right after the last episode watched to the end. Null when the series
     * has never been started or has been finished entirely.
     */
    fun resumeEpisode(entryId: String, episodes: List<Episode>): Episode? {
        if (episodes.isEmpty()) return null
        val saved = repository.progressFor(entryId) ?: return null
        if (saved.kind != MediaKind.SERIES) return null
        val index = episodes.indexOfFirst { it.streamUrl == saved.streamUrl }
            .takeIf { it >= 0 }
            ?: episodes.indexOfFirst {
                it.season == saved.season && it.number == saved.episodeNumber
            }
        if (index < 0) return null
        return if (saved.completed) episodes.getOrNull(index + 1) else episodes[index]
    }

    /**
     * Where playback of a title should pick up again, in milliseconds. Returns 0
     * for live channels, for titles never started, and for ones already watched
     * to the end, so those always open from the beginning.
     */
    fun resumePositionFor(entryId: String, streamUrl: String? = null): Long {
        val saved = repository.progressFor(entryId) ?: return 0L
        if (saved.kind == MediaKind.LIVE) return 0L
        if (saved.completed) return 0L
        // A series keeps one position per show, so an episode picked by hand must
        // never inherit the position of a different one.
        if (streamUrl != null && saved.streamUrl.isNotBlank() && saved.streamUrl != streamUrl) {
            return 0L
        }
        if (saved.durationMs > 0L && saved.durationMs - saved.positionMs < 90_000L) return 0L
        return saved.positionMs.coerceAtLeast(0L)
    }

    fun clearProgress() = repository.clearProgress()

    fun clearCatalogCache() = repository.clearCatalogCache()

    fun wipeEverything() {
        repository.wipeEverything()
        _parentalUnlocked.value = false
    }

    fun vaultSizeBytes(): Long = repository.vaultSizeBytes()

    /** Space used on the device, split by kind. Reads the disk: call off the main thread. */
    fun storageUsage(): StorageUsage = repository.storageUsage()

    fun clearTemporaryCache() = repository.clearTemporaryCache()

    fun refreshProviderInfo() {
        viewModelScope.launch { repository.refreshProviderInfo() }
    }

    fun unlockParental(pin: String): Boolean {
        val ok = settingsStore.verifyPin(pin)
        if (ok) _parentalUnlocked.value = true
        return ok
    }

    fun lockParental() {
        _parentalUnlocked.value = false
    }

    fun checkDns() {
        val host = activeAccount?.let { account ->
            if (account.server.isNotBlank()) account.server else account.m3uUrl
        }?.takeIf { it.isNotBlank() } ?: "cloudflare.com"

        viewModelScope.launch {
            _dnsChecking.value = true
            _dnsCheck.value = repository.checkDns(host)
            _dnsChecking.value = false
        }
    }

    fun runSpeedTest() {
        viewModelScope.launch {
            _speedRunning.value = true
            _speedResult.value = repository.runSpeedTest().getOrNull()
            _speedRunning.value = false
        }
    }

    private companion object {
        /** A slow network must never keep a paying customer staring at a spinner. */
        val STARTUP_CHECK_TIMEOUT_MS: Long = TimeUnit.SECONDS.toMillis(7)
    }
}
