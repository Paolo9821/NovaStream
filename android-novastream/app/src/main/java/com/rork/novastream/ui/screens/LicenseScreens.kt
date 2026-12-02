package com.rork.novastream.ui.screens

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.CloudOff
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.PauseCircle
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Timer
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.rork.novastream.data.local.BlockReason
import com.rork.novastream.data.local.DeviceIdentity
import com.rork.novastream.data.local.LicenseStatus
import com.rork.novastream.data.local.ONLINE_GRACE_DAYS
import com.rork.novastream.ui.components.BrandMark
import com.rork.novastream.ui.components.tvFocusFrame
import com.rork.novastream.ui.i18n.Language
import com.rork.novastream.ui.i18n.LocalStrings
import com.rork.novastream.ui.theme.LocalNovaAccents
import java.text.DateFormat
import java.util.Date
import java.util.Locale
import kotlinx.coroutines.delay

/** Medium date in the language currently selected in Settings. */
internal fun licenseDate(epochMs: Long, language: Language): String =
    DateFormat.getDateInstance(DateFormat.LONG, Locale(language.code)).format(Date(epochMs))

/**
 * Hard gate shown once the trial is over, or once a licence period lapsed, and the
 * licence server has no valid licence for this device.
 *
 * Google Play payments policy: this screen must not lead to any payment method
 * outside Google Play (no buy buttons, store links, QR codes to a shop, prices or
 * "pay" wording). It only shows the Device ID and lets the server be asked again.
 */
@Composable
fun LicenseLockedScreen(
    identity: DeviceIdentity,
    expiredAtMs: Long,
    wasPaid: Boolean,
    verifying: Boolean,
    language: Language,
    deviceKey: String,
    deviceKeyExpiresAt: Long,
    onRetry: () -> Unit,
) {
    val strings = LocalStrings.current

    GateScaffold(
        icon = { tint ->
            Icon(
                imageVector = Icons.Rounded.Lock,
                contentDescription = null,
                tint = tint,
                modifier = Modifier.size(38.dp),
            )
        },
        accent = MaterialTheme.colorScheme.error,
        title = if (wasPaid) strings.licensePaidExpiredTitle else strings.licenseExpiredTitle,
        body = if (wasPaid) {
            strings.more.licenseEndedBody.format(licenseDate(expiredAtMs, language))
        } else {
            strings.licenseExpiredBody.format(licenseDate(expiredAtMs, language))
        },
        identity = identity,
        footnote = strings.more.licenseGateHint,
        showHubAddress = true,
        deviceKey = deviceKey,
        deviceKeyExpiresAt = deviceKeyExpiresAt,
        showKey = true,
    ) {
        RecheckButton(verifying = verifying, onRetry = onRetry, primary = true)
    }
}

/**
 * Gate shown when the server actively refuses this device — revoked or paused by
 * the owner — or when it has not been reachable for longer than the grace window.
 */
@Composable
fun LicenseBlockedScreen(
    identity: DeviceIdentity,
    reason: BlockReason,
    note: String,
    verifying: Boolean,
    lastVerifiedAtMs: Long,
    language: Language,
    deviceKey: String,
    deviceKeyExpiresAt: Long,
    onRetry: () -> Unit,
) {
    val strings = LocalStrings.current
    val accents = LocalNovaAccents.current

    val accent: Color = when (reason) {
        BlockReason.REVOKED -> MaterialTheme.colorScheme.error
        BlockReason.SUSPENDED -> accents.privacy
        BlockReason.UNVERIFIED -> MaterialTheme.colorScheme.primary
    }
    val icon = when (reason) {
        BlockReason.REVOKED -> Icons.Rounded.Lock
        BlockReason.SUSPENDED -> Icons.Rounded.PauseCircle
        BlockReason.UNVERIFIED -> Icons.Rounded.CloudOff
    }

    GateScaffold(
        icon = { tint ->
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = tint,
                modifier = Modifier.size(38.dp),
            )
        },
        accent = accent,
        title = when (reason) {
            BlockReason.REVOKED -> strings.licenseRevokedTitle
            BlockReason.SUSPENDED -> strings.licenseSuspendedTitle
            BlockReason.UNVERIFIED -> strings.licenseUnverifiedTitle
        },
        body = when (reason) {
            BlockReason.REVOKED -> strings.licenseRevokedBody
            BlockReason.SUSPENDED -> strings.licenseSuspendedBody
            BlockReason.UNVERIFIED -> strings.licenseUnverifiedBody.format(ONLINE_GRACE_DAYS)
        },
        note = note,
        identity = identity,
        // A revoked licence is solved like an expired one: from the website.
        footnote = if (reason == BlockReason.REVOKED) {
            strings.more.licenseGateHint
        } else if (lastVerifiedAtMs > 0L) {
            strings.licenseLastCheck.format(licenseDate(lastVerifiedAtMs, language))
        } else {
            strings.licenseNeverChecked
        },
        showHubAddress = reason == BlockReason.REVOKED,
        deviceKey = deviceKey,
        deviceKeyExpiresAt = deviceKeyExpiresAt,
        // Offline devices cannot get a key: no point in an endless spinner.
        showKey = reason != BlockReason.UNVERIFIED,
    ) {
        RecheckButton(verifying = verifying, onRetry = onRetry, primary = true)
    }
}

/** Shared full-screen layout of the two hard gates. */
@Composable
private fun GateScaffold(
    icon: @Composable (Color) -> Unit,
    accent: Color,
    title: String,
    body: String,
    identity: DeviceIdentity,
    footnote: String,
    note: String = "",
    showHubAddress: Boolean = false,
    deviceKey: String = "",
    deviceKeyExpiresAt: Long = 0L,
    showKey: Boolean = false,
    actions: @Composable () -> Unit,
) {
    Surface(
        modifier = Modifier.fillMaxSize(),
        color = MaterialTheme.colorScheme.background,
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .windowInsetsPadding(WindowInsets.safeDrawing)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 22.dp, vertical = 20.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            BrandMark(size = 40.dp)
            Spacer(Modifier.height(28.dp))
            Box(
                modifier = Modifier
                    .size(84.dp)
                    .background(accent.copy(alpha = 0.12f), CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                icon(accent)
            }
            Spacer(Modifier.height(20.dp))
            Text(
                text = title,
                style = MaterialTheme.typography.headlineSmall,
                fontWeight = FontWeight.Bold,
                textAlign = TextAlign.Center,
            )
            Spacer(Modifier.height(8.dp))
            Text(
                text = body,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Center,
            )
            if (note.isNotBlank()) {
                Spacer(Modifier.height(10.dp))
                Surface(shape = RoundedCornerShape(14.dp), color = accent.copy(alpha = 0.10f)) {
                    Text(
                        text = note,
                        style = MaterialTheme.typography.bodySmall,
                        color = accent,
                        textAlign = TextAlign.Center,
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                    )
                }
            }

            Spacer(Modifier.height(26.dp))
            DeviceIdentityCard(identity = identity)
            if (showKey) {
                Spacer(Modifier.height(12.dp))
                GateKeyCard(deviceKey = deviceKey, deviceKeyExpiresAt = deviceKeyExpiresAt)
            }

            Spacer(Modifier.height(24.dp))
            actions()

            Spacer(Modifier.height(16.dp))
            Text(
                text = footnote,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Center,
                modifier = Modifier.padding(horizontal = 8.dp),
            )
            if (showHubAddress) {
                Spacer(Modifier.height(10.dp))
                DeviceHubAddress()
            }
            Spacer(Modifier.height(12.dp))
        }
    }
}

/**
 * The six-character website key with its countdown. With it (and the Device ID)
 * the website can manage this device and send a licence transfer to it. No link
 * and no payment wording here (Google Play payments policy).
 */
@Composable
private fun GateKeyCard(deviceKey: String, deviceKeyExpiresAt: Long) {
    val strings = LocalStrings.current
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(deviceKeyExpiresAt) {
        while (true) {
            now = System.currentTimeMillis()
            delay(1_000L)
        }
    }
    val remainingMs = (deviceKeyExpiresAt - now).coerceAtLeast(0L)
    // A key past its time is dead on the server: hide it until the new one arrives.
    val keyShown = if (deviceKeyExpiresAt > 0L && remainingMs == 0L) "" else deviceKey
    val seconds = ((remainingMs + 999L) / 1000L).toInt()

    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(18.dp),
        color = MaterialTheme.colorScheme.primary.copy(alpha = 0.10f),
    ) {
        Column(Modifier.padding(18.dp)) {
            Text(
                text = strings.webManageKeyLabel,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Spacer(Modifier.height(8.dp))
            if (keyShown.isBlank()) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                    Spacer(Modifier.width(10.dp))
                    Text(strings.webManageKeyLoading, style = MaterialTheme.typography.bodyMedium)
                }
            } else {
                Text(
                    text = keyShown.chunked(3).joinToString(" "),
                    style = MaterialTheme.typography.headlineMedium,
                    fontFamily = FontFamily.Monospace,
                    fontWeight = FontWeight.Bold,
                    color = MaterialTheme.colorScheme.primary,
                )
                if (deviceKeyExpiresAt > 0L) {
                    Spacer(Modifier.height(10.dp))
                    LinearProgressIndicator(
                        progress = { (remainingMs.toFloat() / GATE_KEY_LIFETIME_MS).coerceIn(0f, 1f) },
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(4.dp)
                            .clip(RoundedCornerShape(2.dp)),
                        color = if (seconds <= 30) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary,
                        trackColor = MaterialTheme.colorScheme.surfaceVariant,
                        gapSize = 0.dp,
                        drawStopIndicator = {},
                    )
                    Spacer(Modifier.height(6.dp))
                    Text(
                        text = strings.webManageKeyExpires.format("%d:%02d".format(seconds / 60, seconds % 60)),
                        style = MaterialTheme.typography.labelMedium,
                        fontFamily = FontFamily.Monospace,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            Spacer(Modifier.height(12.dp))
            Text(
                text = strings.more.licenseGateKeyHint,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

private const val GATE_KEY_LIFETIME_MS: Long = 5 * 60 * 1000L

/**
 * Shown at launch while the licence server is being asked about this device, and
 * the cached answer is not good enough to let the app open right away.
 */
@Composable
fun LicenseCheckScreen(identity: DeviceIdentity) {
    val strings = LocalStrings.current

    Surface(
        modifier = Modifier.fillMaxSize(),
        color = MaterialTheme.colorScheme.background,
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .windowInsetsPadding(WindowInsets.safeDrawing)
                .padding(horizontal = 28.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            BrandMark(size = 44.dp)
            Spacer(Modifier.height(28.dp))
            CircularProgressIndicator(strokeWidth = 3.dp, modifier = Modifier.size(30.dp))
            Spacer(Modifier.height(22.dp))
            Text(
                text = strings.licenseStartupTitle,
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
                textAlign = TextAlign.Center,
            )
            Spacer(Modifier.height(8.dp))
            Text(
                text = strings.licenseStartupBody,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Center,
            )
            Spacer(Modifier.height(20.dp))
            Text(
                text = "${strings.deviceIdLabel} · ${identity.deviceId}",
                style = MaterialTheme.typography.labelSmall,
                fontFamily = FontFamily.Monospace,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

/** "Check license" action: asks the server again straight away. */
@Composable
private fun RecheckButton(verifying: Boolean, onRetry: () -> Unit, primary: Boolean = false) {
    val strings = LocalStrings.current
    val content: @Composable () -> Unit = {
        if (verifying) {
            CircularProgressIndicator(
                strokeWidth = 2.dp,
                color = if (primary) MaterialTheme.colorScheme.onPrimary
                else MaterialTheme.colorScheme.primary,
                modifier = Modifier.size(18.dp),
            )
        } else {
            Icon(
                imageVector = Icons.Rounded.Refresh,
                contentDescription = null,
                modifier = Modifier.size(20.dp),
            )
        }
        Spacer(Modifier.width(10.dp))
        Text(
            text = if (verifying) strings.licenseChecking else strings.more.licenseCheckAction,
            fontWeight = FontWeight.SemiBold,
        )
    }

    if (primary) {
        Button(
            onClick = onRetry,
            enabled = !verifying,
            modifier = Modifier
                .fillMaxWidth()
                .height(54.dp),
            shape = RoundedCornerShape(14.dp),
        ) { content() }
    } else {
        OutlinedButton(
            onClick = onRetry,
            enabled = !verifying,
            modifier = Modifier
                .fillMaxWidth()
                .height(54.dp),
            shape = RoundedCornerShape(14.dp),
        ) { content() }
    }
}

/** White card showing the MAC and the device id, with a one-tap copy action. */
@Composable
fun DeviceIdentityCard(
    identity: DeviceIdentity,
    modifier: Modifier = Modifier,
) {
    val strings = LocalStrings.current
    val clipboard = LocalClipboardManager.current
    val haptics = LocalHapticFeedback.current
    var copied by remember { mutableStateOf(false) }

    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(18.dp),
        color = MaterialTheme.colorScheme.surface,
    ) {
        Column(Modifier.padding(18.dp)) {
            Text(
                text = strings.deviceIdentityLabel,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Spacer(Modifier.height(8.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(
                        text = identity.macAddress,
                        style = MaterialTheme.typography.headlineSmall,
                        fontFamily = FontFamily.Monospace,
                        fontWeight = FontWeight.SemiBold,
                    )
                    Spacer(Modifier.height(4.dp))
                    Text(
                        text = "${strings.deviceIdLabel} · ${identity.deviceId}",
                        style = MaterialTheme.typography.bodySmall,
                        fontFamily = FontFamily.Monospace,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                IconButton(
                    onClick = {
                        clipboard.setText(AnnotatedString(identity.deviceId))
                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                        copied = true
                    },
                    modifier = Modifier
                        .size(44.dp)
                        .clip(CircleShape)
                        .background(MaterialTheme.colorScheme.primaryContainer),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.ContentCopy,
                        contentDescription = strings.copyIdentifier,
                        tint = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.size(20.dp),
                    )
                }
            }
            Spacer(Modifier.height(14.dp))
            HorizontalDivider(color = LocalNovaAccents.current.hairline)
            Spacer(Modifier.height(14.dp))
            Text(
                text = if (copied) strings.identifierCopied else strings.licenseBoundNote,
                style = MaterialTheme.typography.bodySmall,
                color = if (copied) LocalNovaAccents.current.live
                else MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

/**
 * Amber trial strip shown at the top of Home while the free window is running.
 * Informational only: no purchase action (Google Play payments policy).
 */
@Composable
fun TrialBanner(
    trial: LicenseStatus.Trial,
    language: Language,
    modifier: Modifier = Modifier,
) {
    val strings = LocalStrings.current
    val accents = LocalNovaAccents.current
    val lastDay = trial.daysRemaining <= 1
    val accent: Color = if (lastDay) MaterialTheme.colorScheme.error else accents.privacy
    val progress by animateFloatAsState(
        targetValue = trial.usedFraction,
        animationSpec = spring(stiffness = 220f),
        label = "trialProgress",
    )

    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(16.dp),
        color = MaterialTheme.colorScheme.surface,
    ) {
        Row(modifier = Modifier.height(IntrinsicSize.Min)) {
            Box(
                modifier = Modifier
                    .width(4.dp)
                    .fillMaxHeight()
                    .background(accent),
            )
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(14.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(
                    imageVector = Icons.Rounded.Timer,
                    contentDescription = null,
                    tint = accent,
                    modifier = Modifier.size(24.dp),
                )
                Spacer(Modifier.width(12.dp))
                Column(Modifier.weight(1f)) {
                    Text(
                        text = if (lastDay) strings.trialLastDay
                        else strings.trialDaysRemaining.format(trial.daysRemaining),
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                    )
                    Text(
                        text = strings.trialActiveUntil.format(
                            licenseDate(trial.expiresAtMs, language)
                        ),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Spacer(Modifier.height(10.dp))
                    LinearProgressIndicator(
                        progress = { progress },
                        color = accent,
                        trackColor = accents.hairline,
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(6.dp)
                            .clip(RoundedCornerShape(3.dp)),
                        gapSize = 0.dp,
                        drawStopIndicator = {},
                    )
                }
            }
        }
    }
}
