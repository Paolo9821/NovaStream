package com.rork.novastream

import android.app.UiModeManager
import android.content.Context
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.rork.novastream.data.local.CrashReporter
import com.rork.novastream.data.local.DeviceProfile
import com.rork.novastream.data.local.LicenseStatus
import com.rork.novastream.data.local.ReviewPrompt
import com.rork.novastream.data.local.ThemeMode
import com.rork.novastream.ui.components.LocalIsTv
import com.rork.novastream.ui.i18n.LocalStrings
import com.rork.novastream.ui.i18n.stringsFor
import com.rork.novastream.ui.navigation.AppNavigation
import com.rork.novastream.ui.screens.CrashScreen
import com.rork.novastream.ui.screens.LicenseBlockedScreen
import com.rork.novastream.ui.screens.LicenseCheckScreen
import com.rork.novastream.ui.screens.LicenseLockedScreen
import com.rork.novastream.ui.screens.OnboardingScreen
import com.rork.novastream.ui.screens.TermsScreen
import com.rork.novastream.ui.theme.AppTheme
import com.rork.novastream.ui.vm.AppViewModel

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Edge to edge the supported way. Window.setStatusBarColor and
        // setNavigationBarColor are deprecated from Android 15, where the
        // platform always draws the bars itself: the transparent styles below
        // are what the system reads instead, and it picks icon contrast on its
        // own. NovaStream is a dark app, so both bars are declared dark.
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(TRANSPARENT_SCRIM),
            navigationBarStyle = SystemBarStyle.dark(TRANSPARENT_SCRIM),
        )
        // Counts this launch. Nothing is shown here: the rating prompt only
        // becomes due after a few days and a handful of openings.
        ReviewPrompt.noteLaunch(this)
        setContent {
            val viewModel: AppViewModel = viewModel()
            val settings by viewModel.settings.collectAsStateWithLifecycle()
            val license by viewModel.license.collectAsStateWithLifecycle()
            val webPlaylistEvent by viewModel.webPlaylistEvent.collectAsStateWithLifecycle()
            val startupChecking by viewModel.startupChecking.collectAsStateWithLifecycle()
            val deviceKey by viewModel.deviceKey.collectAsStateWithLifecycle()
            val deviceKeyExpiresAt by viewModel.deviceKeyExpiresAt.collectAsStateWithLifecycle()
            val darkTheme = when (settings.themeMode) {
                ThemeMode.SYSTEM -> isSystemInDarkTheme()
                ThemeMode.LIGHT -> false
                ThemeMode.DARK -> true
            }
            val strings = remember(settings.language) { stringsFor(settings.language) }
            // Survives a crash instead of letting the app disappear silently.
            var crashReport by remember { mutableStateOf(CrashReporter.pending(this)) }
            val suggestedProfile = remember { detectDeviceProfile() }
            // A remote-controlled screen: the QR fallback replaces typing a URL.
            val isTv = settings.deviceProfile == DeviceProfile.TV ||
                suggestedProfile == DeviceProfile.TV

            // The trial can lapse while the app sits in the background.
            val lifecycleOwner = LocalLifecycleOwner.current
            DisposableEffect(lifecycleOwner) {
                val observer = LifecycleEventObserver { _, event ->
                    if (event != Lifecycle.Event.ON_RESUME) return@LifecycleEventObserver
                    viewModel.refreshLicense()
                    // A box left on for days never gets a fresh launch: the update
                    // schedule is checked again every time the app comes forward.
                    viewModel.checkScheduledUpdate()
                }
                lifecycleOwner.lifecycle.addObserver(observer)
                onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
            }

            // Play's own rating sheet, asked for once the app has actually been
            // used and only while everything is in order: never on the licence
            // screens, never during onboarding, and never right after a crash.
            val readyToRate = license.termsAccepted &&
                settings.onboardingDone &&
                crashReport == null &&
                (license.status is LicenseStatus.Licensed || license.status is LicenseStatus.Trial)
            LaunchedEffect(readyToRate) {
                if (!readyToRate) return@LaunchedEffect
                if (!ReviewPrompt.isDue(this@MainActivity)) return@LaunchedEffect
                ReviewPrompt.request(this@MainActivity)
            }

            // Short notice when the website added or removed a playlist here.
            LaunchedEffect(webPlaylistEvent) {
                val event = webPlaylistEvent ?: return@LaunchedEffect
                val lines = listOfNotNull(strings.webManageKeyUsed.takeIf { event.keyUsed }) +
                    event.added.map { strings.webPlaylistAdded.format(it) } +
                    event.removed.map { strings.webPlaylistRemoved.format(it) }
                if (lines.isNotEmpty()) {
                    android.widget.Toast.makeText(
                        this@MainActivity,
                        lines.joinToString("\n"),
                        android.widget.Toast.LENGTH_LONG,
                    ).show()
                }
                viewModel.consumeWebPlaylistEvent()
            }

            CompositionLocalProvider(
                LocalStrings provides strings,
                LocalIsTv provides isTv,
            ) {
                AppTheme(darkTheme = darkTheme) {
                    val status = license.status
                    // Cached trial/licence answers open the app instantly; anything
                    // else waits for the launch check so a fresh payment lands first.
                    val awaitingVerdict = startupChecking &&
                        status !is LicenseStatus.Trial &&
                        status !is LicenseStatus.Licensed

                    // While a lock screen is up, keep its website key fresh (renewed the
                    // moment it expires) and quietly ask about the licence now and then,
                    // so an activation or a transfer made on the site unlocks by itself.
                    val gateShown = !awaitingVerdict && license.termsAccepted && settings.onboardingDone &&
                        (status is LicenseStatus.Expired || status is LicenseStatus.Blocked)
                    LaunchedEffect(gateShown) {
                        if (!gateShown) return@LaunchedEffect
                        var lastLicenseCheck = System.currentTimeMillis()
                        while (true) {
                            viewModel.syncWebPlaylists()
                            val untilExpiry = viewModel.deviceKeyExpiresAt.value - System.currentTimeMillis()
                            val wait = if (untilExpiry > 0L) minOf(untilExpiry + 500L, GATE_POLL_MS) else GATE_POLL_MS
                            kotlinx.coroutines.delay(wait)
                            if (System.currentTimeMillis() - lastLicenseCheck >= GATE_LICENSE_CHECK_MS) {
                                lastLicenseCheck = System.currentTimeMillis()
                                viewModel.checkLicenseQuietly()
                            }
                        }
                    }

                    when {
                        crashReport != null -> CrashScreen(
                            report = crashReport.orEmpty(),
                            onContinue = {
                                CrashReporter.clear(this)
                                crashReport = null
                            },
                        )

                        !license.termsAccepted -> TermsScreen(
                            onAccept = { viewModel.acceptTerms() },
                            onDecline = { finishAffinity() },
                        )

                        !settings.onboardingDone -> OnboardingScreen(
                            suggestedProfile = suggestedProfile,
                            onConfirm = { profile ->
                                viewModel.settingsStore.completeOnboarding(profile)
                            },
                        )

                        awaitingVerdict -> LicenseCheckScreen(identity = license.identity)

                        status is LicenseStatus.Expired -> LicenseLockedScreen(
                            identity = license.identity,
                            expiredAtMs = status.expiredAtMs,
                            wasPaid = status.wasPaid,
                            verifying = license.verifying,
                            language = settings.language,
                            deviceKey = deviceKey,
                            deviceKeyExpiresAt = deviceKeyExpiresAt,
                            onRetry = { viewModel.syncLicense(force = true) },
                        )

                        status is LicenseStatus.Blocked -> LicenseBlockedScreen(
                            identity = license.identity,
                            reason = status.reason,
                            note = status.note,
                            verifying = license.verifying,
                            lastVerifiedAtMs = license.lastVerifiedAtMs,
                            language = settings.language,
                            deviceKey = deviceKey,
                            deviceKeyExpiresAt = deviceKeyExpiresAt,
                            onRetry = { viewModel.syncLicense(force = true) },
                        )

                        else -> AppNavigation(viewModel = viewModel)
                    }
                }
            }
        }
    }

    /** Pre-selects the most likely answer on the welcome screen. */
    private fun detectDeviceProfile(): DeviceProfile {
        val uiModeManager = getSystemService(Context.UI_MODE_SERVICE) as? UiModeManager
        val isTelevision = uiModeManager?.currentModeType == Configuration.UI_MODE_TYPE_TELEVISION ||
            packageManager.hasSystemFeature(PackageManager.FEATURE_LEANBACK)
        return if (isTelevision) DeviceProfile.TV else DeviceProfile.PHONE
    }

    private companion object {
        /** How often a lock screen asks for a fresh key at most. */
        const val GATE_POLL_MS: Long = 10_000L

        /** How often a lock screen quietly re-checks the licence. */
        const val GATE_LICENSE_CHECK_MS: Long = 30_000L

        /** Fully transparent scrim: the app paints its own background. */
        const val TRANSPARENT_SCRIM = 0x00000000
    }
}
