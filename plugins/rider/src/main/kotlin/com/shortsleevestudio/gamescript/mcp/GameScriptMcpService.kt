package com.shortsleevestudio.gamescript.mcp

import com.intellij.credentialStore.CredentialAttributes
import com.intellij.credentialStore.generateServiceName
import com.intellij.ide.passwordSafe.PasswordSafe
import com.intellij.ide.plugins.PluginManagerCore
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.Service
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.extensions.PluginId
import com.intellij.openapi.project.Project
import com.shortsleevestudio.gamescript.actions.OpenEditorAction
import com.shortsleevestudio.gamescript.settings.GameScriptSettings
import java.net.BindException
import java.security.MessageDigest
import java.security.SecureRandom

/**
 * Runs GameScript's MCP server for one project and keeps it in line with the settings
 * (Settings > Tools > GameScript), like the VS Code extension's plugins/vscode/src/mcp/index.ts.
 *
 * Each project gets its own address and token, so Claude Code in one project cannot reach
 * another project's GameScript:
 * - the port defaults to one derived from the project path (stable across sessions), or the
 *   port set in the settings;
 * - the bearer token is generated once per project and kept in the IDE's password safe, so
 *   the command given to Claude Code stays valid across restarts.
 */
@Service(Service.Level.PROJECT)
class GameScriptMcpService(private val project: Project) : Disposable {
    /** Opens the editor without waiting: a modal dialog must not hold up a tool call indefinitely. */
    val rpc = WebviewRpc(openEditor = {
        ApplicationManager.getApplication().invokeLater({ OpenEditorAction.openEditor(project) }, project.disposed)
    })

    /** The running server and the token it checks (read together: the copied command must match). */
    private class Running(val server: McpHttpServer, val token: String)

    @Volatile
    private var running: Running? = null
    private val lock = Any()

    /** The running server's address, or null when it is not running. */
    val url: String? get() = running?.server?.url

    /** Stop the server and start it again with the current settings. Call off the UI thread. */
    fun restart() {
        synchronized(lock) {
            running?.server?.stop()
            running = null
            val settings = GameScriptSettings.getInstance(project).state
            if (!settings.mcpEnabled || project.isDisposed) return

            val port = settings.mcpPort.takeIf { it > 0 } ?: automaticPort()
            try {
                val token = token()
                val candidate = McpHttpServer(
                    port = port,
                    token = token,
                    version = pluginVersion(),
                    project = project.name,
                    manifest = McpManifest.load(),
                    callTool = rpc::call,
                )
                candidate.start()
                running = Running(candidate, token)
            } catch (e: Exception) {
                LOG.warn("GameScript MCP server did not start", e)
                notify(
                    if (e is BindException) {
                        "The MCP server for Claude could not start: port $port is already in use, by another program or " +
                            "project. Set a port in Settings > Tools > GameScript."
                    } else {
                        "The MCP server for Claude could not start: ${e.message ?: e}"
                    },
                    NotificationType.WARNING
                )
            }
        }
    }

    /** The command that adds this project's GameScript to Claude Code, or null when the server is not running. */
    fun claudeCommand(): String? {
        val current = running ?: return null
        return "claude mcp add --scope local --transport http gamescript ${current.server.url} --header \"Authorization: Bearer ${current.token}\""
    }

    /** Replace the token (the old one stops working) and restart the server. Call off the UI thread. */
    fun regenerateToken() {
        PasswordSafe.instance.setPassword(credentials(), newToken())
        restart()
    }

    private fun token(): String {
        val stored = PasswordSafe.instance.getPassword(credentials())
        if (!stored.isNullOrEmpty()) return stored
        return newToken().also { PasswordSafe.instance.setPassword(credentials(), it) }
    }

    private fun credentials() = CredentialAttributes(generateServiceName("GameScript", "MCP token ${projectKey()}"))

    /** Hex SHA-256 of the project path, or null for a project without one. */
    private fun projectHash(): String? {
        val path = project.basePath ?: return null
        return MessageDigest.getInstance("SHA-256").digest(path.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
    }

    private fun projectKey(): String = projectHash()?.take(16) ?: "no-project"

    /** The port used when none is set: stable for the project, different across projects. */
    private fun automaticPort(): Int {
        val hash = projectHash() ?: return BASE_PORT
        return BASE_PORT + (hash.take(8).toLong(16) % PORT_RANGE).toInt()
    }

    private fun pluginVersion(): String =
        PluginManagerCore.getPlugin(PluginId.getId(PLUGIN_ID))?.version ?: "0.0.0"

    fun notify(message: String, type: NotificationType = NotificationType.INFORMATION) {
        NotificationGroupManager.getInstance().getNotificationGroup("GameScript")
            .createNotification("GameScript", message, type)
            .notify(project)
    }

    override fun dispose() {
        synchronized(lock) {
            running?.server?.stop()
            running = null
        }
        rpc.failAll("The project was closed.")
    }

    companion object {
        private val LOG = Logger.getInstance(GameScriptMcpService::class.java)
        private const val PLUGIN_ID = "com.shortsleevestudio.gamescript"

        /** Automatic ports are BASE_PORT .. BASE_PORT + PORT_RANGE - 1. */
        private const val BASE_PORT = 47801
        private const val PORT_RANGE = 1000

        private fun newToken(): String {
            val bytes = ByteArray(32).also { SecureRandom().nextBytes(it) }
            return bytes.joinToString("") { "%02x".format(it) }
        }

        fun getInstance(project: Project): GameScriptMcpService = project.getService(GameScriptMcpService::class.java)
    }
}
