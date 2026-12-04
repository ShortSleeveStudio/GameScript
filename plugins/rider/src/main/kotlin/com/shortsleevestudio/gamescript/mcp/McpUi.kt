package com.shortsleevestudio.gamescript.mcp

import com.intellij.notification.NotificationType
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.ide.CopyPasteManager
import com.intellij.openapi.options.BoundConfigurable
import com.intellij.openapi.project.Project
import com.intellij.openapi.startup.ProjectActivity
import com.intellij.ui.dsl.builder.bindIntText
import com.intellij.ui.dsl.builder.bindSelected
import com.intellij.ui.dsl.builder.panel
import com.shortsleevestudio.gamescript.settings.GameScriptSettings
import java.awt.datatransfer.StringSelection

/** Starts the project's MCP server when the project opens. */
class McpStartupActivity : ProjectActivity {
    override suspend fun execute(project: Project) {
        GameScriptMcpService.getInstance(project).restart()
    }
}

/** Tools > Copy Claude MCP Command */
class CopyMcpCommandAction : AnAction() {
    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        val service = GameScriptMcpService.getInstance(project)
        ApplicationManager.getApplication().executeOnPooledThread {
            val command = service.claudeCommand()
            if (command == null) {
                service.notify(
                    "The MCP server is not running. Turn it on in Settings > Tools > GameScript.",
                    NotificationType.WARNING
                )
                return@executeOnPooledThread
            }
            CopyPasteManager.getInstance().setContents(StringSelection(command))
            service.notify(
                "Copied the command that connects Claude Code to this project's GameScript. Run it in a terminal in the project's folder."
            )
        }
    }

    override fun update(e: AnActionEvent) {
        e.presentation.isEnabledAndVisible = e.project != null
    }

    override fun getActionUpdateThread() = ActionUpdateThread.BGT
}

/** Tools > Regenerate Claude MCP Token */
class RegenerateMcpTokenAction : AnAction() {
    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        val service = GameScriptMcpService.getInstance(project)
        ApplicationManager.getApplication().executeOnPooledThread {
            service.regenerateToken()
            service.notify(
                "New MCP token created. Run \"Copy Claude MCP Command\" again and re-add the server in Claude Code."
            )
        }
    }

    override fun update(e: AnActionEvent) {
        e.presentation.isEnabledAndVisible = e.project != null
    }

    override fun getActionUpdateThread() = ActionUpdateThread.BGT
}

/** Settings > Tools > GameScript */
class GameScriptConfigurable(private val project: Project) : BoundConfigurable("GameScript") {
    override fun createPanel() = panel {
        val state = GameScriptSettings.getInstance(project).state
        group("Claude (MCP server)") {
            row {
                checkBox("Run a local MCP server so Claude can read and edit this project's GameScript content")
                    .bindSelected(state::mcpEnabled)
                    .comment("127.0.0.1 only, token required. Connect with Tools > Copy Claude MCP Command.")
            }
            row("Port:") {
                intTextField(0..65535)
                    .bindIntText(state::mcpPort)
                    .comment("0: automatic, a port derived from the project, so each project has its own")
            }
        }
    }

    override fun apply() {
        super.apply()
        val service = GameScriptMcpService.getInstance(project)
        ApplicationManager.getApplication().executeOnPooledThread { service.restart() }
    }
}
