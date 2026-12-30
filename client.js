/**
 * Adaptive context window — browser half: one settings section on the settings
 * page editing the plugin's config namespace (`adaptive-context-window`, the
 * entry id the Host serves through `settings.describe`).
 *
 * The form stages every field through the shared `SettingsFormModel` and writes
 * them in one revision-fenced save, exactly like the official plugin cards.
 *
 * @module @local/adaptive-context-window/client
 */

window.__ModuleLoader__.load({
  id: '@local/adaptive-context-window',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const {
      SettingsForm, SettingsValueField, SettingsFormModel, settingsNumberField,
    } = require('@deepseek-ai/dsh-client-ui-primitives/client')

    /** Client locale namespace of this plugin. */
    const NS = 'settings.adaptiveContextWindow'

    const zh = {
      nav: '上下文自适应',
      description: '按模型路由学习真实输入窗口，并据此决定压缩时机；以下数值留空即使用默认。',
      providersLabel: '生效路由',
      providersHint: 'provider 名列表，逗号分隔，支持 local-* 通配；留空表示全部路由。',
      thresholdRatioLabel: '触发比例',
      thresholdRatioHint: '学习窗口达到该比例（0–1）时触发压缩。',
      retainRatioLabel: '保留比例',
      retainRatioHint: '压缩后逐字保留的近期消息占消息预算的比例（0–1）。',
      headroomTokensLabel: '余量上限',
      headroomTokensHint: '触发线之上保留的安全余量 token 数上限。',
      headroomRatioLabel: '余量比例',
      headroomRatioHint: '余量同时不超过学习窗口乘以该比例，避免小窗口被固定余量挤压。',
      safetyMarginTokensLabel: '基础安全边际',
      safetyMarginTokensHint: '把被拒请求大小换算为窗口上界时扣除的 token 数。',
      marginStepTokensLabel: '溢出递增边际',
      marginStepTokensHint: '每多一次溢出记录，安全边际追加的 token 数。',
      maxSafetyMarginTokensLabel: '边际上限',
      maxSafetyMarginTokensHint: '递增后的安全边际封顶值。',
      evidenceTtlEventsLabel: '证据有效期',
      evidenceTtlEventsHint: '拒绝证据超过多少个事件后过期；0 表示永久有效。',
      onlyWhenLearnedLabel: '仅学习后接管',
      onlyWhenLearnedHint: '开启时，未学到窗口证据前完全让位给默认压缩后端（true/false）。',
      logDecisionsLabel: '记录决策日志',
      logDecisionsHint: '把每次自适应压缩与恢复决策写入宿主日志（true/false）。',
      overridden: '已覆盖',
      reset: '恢复默认',
      readOnly: '本部署的设置为只读。',
      unavailable: '该插件当前未加载，暂时无法配置。',
      save: '保存',
      saving: '保存中…',
      saveFailed: '本部署没有接受这些值，已保留供你修改。',
      invalidNumber: '请输入数字；留空表示使用默认值。',
      invalidValue: '格式不正确；留空表示使用默认值。',
    }

    const en = {
      nav: 'Adaptive context window',
      description: 'Learns each route\'s real input window and moves the compaction trigger to match; blank fields use defaults.',
      providersLabel: 'Routes',
      providersHint: 'Comma-separated provider names; local-* wildcards allowed. Blank means every route.',
      thresholdRatioLabel: 'Threshold ratio',
      thresholdRatioHint: 'Fraction (0–1) of the learned window that triggers compaction.',
      retainRatioLabel: 'Retain ratio',
      retainRatioHint: 'Fraction (0–1) of the message budget kept verbatim after compaction.',
      headroomTokensLabel: 'Headroom cap',
      headroomTokensHint: 'Token cap of the safety headroom kept above the trigger.',
      headroomRatioLabel: 'Headroom ratio',
      headroomRatioHint: 'Headroom also stays under the learned window times this fraction, so small windows keep a fair trigger.',
      safetyMarginTokensLabel: 'Base safety margin',
      safetyMarginTokensHint: 'Tokens subtracted from a refused request size to bound the window.',
      marginStepTokensLabel: 'Overflow step',
      marginStepTokensHint: 'Tokens added to the safety margin per recorded overflow.',
      maxSafetyMarginTokensLabel: 'Margin cap',
      maxSafetyMarginTokensHint: 'Ceiling of the escalated safety margin.',
      evidenceTtlEventsLabel: 'Evidence TTL',
      evidenceTtlEventsHint: 'Events after which refusal evidence goes stale; 0 keeps it forever.',
      onlyWhenLearnedLabel: 'Only when learned',
      onlyWhenLearnedHint: 'When on, defers to the default compaction backend until evidence exists (true/false).',
      logDecisionsLabel: 'Log decisions',
      logDecisionsHint: 'Writes every adaptive compaction and recovery decision to the host log (true/false).',
      overridden: 'Overridden',
      reset: 'Reset to default',
      readOnly: 'This deployment stores settings read-only.',
      unavailable: 'This plugin is not loaded, so it cannot be configured right now.',
      save: 'Save',
      saving: 'Saving…',
      saveFailed: 'The deployment did not accept these values; they were left for you to correct.',
      invalidNumber: 'Enter a number, or leave blank to use the default.',
      invalidValue: 'Enter a valid value, or leave blank to use the default.',
    }

    /** Fields rendered as numeric inputs. */
    const NUMERIC_FIELDS = new Set([
      'thresholdRatio', 'retainRatio', 'headroomTokens', 'headroomRatio',
      'safetyMarginTokens', 'marginStepTokens', 'maxSafetyMarginTokens',
      'evidenceTtlEvents',
    ])

    /** Field order inside the card: behavior first, then budgets, then evidence. */
    const FIELD_NAMES = [
      'providers', 'thresholdRatio', 'retainRatio', 'headroomTokens', 'headroomRatio',
      'safetyMarginTokens', 'marginStepTokens', 'maxSafetyMarginTokens',
      'evidenceTtlEvents', 'onlyWhenLearned', 'logDecisions',
    ]

    /**
     * A comma-separated list field: an empty draft clears the stored array.
     * @param field - field name inside the namespace section.
     * @returns the field's conversion spec.
     */
    function settingsListField(field) {
      return {
        field,
        format: value => Array.isArray(value) ? value.join(', ') : '',
        parse: (text) => {
          const trimmed = text.trim()
          if (trimmed === '') return { kind: 'clear' }
          const items = trimmed.split(/[,，、\s]+/).filter(item => item.length > 0)
          return items.length > 0 ? { kind: 'set', value: items } : undefined
        },
      }
    }

    /**
     * A true/false field: an empty draft clears the stored boolean.
     * @param field - field name inside the namespace section.
     * @returns the field's conversion spec.
     */
    function settingsBoolField(field) {
      return {
        field,
        format: value => typeof value === 'boolean' ? String(value) : '',
        parse: (text) => {
          const trimmed = text.trim().toLowerCase()
          if (trimmed === '') return { kind: 'clear' }
          if (trimmed === 'true' || trimmed === '1' || trimmed === 'yes') return { kind: 'set', value: true }
          if (trimmed === 'false' || trimmed === '0' || trimmed === 'no') return { kind: 'set', value: false }
          return undefined
        },
      }
    }

    const SPECS = [
      settingsListField('providers'),
      ...FIELD_NAMES.filter(name => NUMERIC_FIELDS.has(name)).map(settingsNumberField),
      settingsBoolField('onlyWhenLearned'),
      settingsBoolField('logDecisions'),
    ]

    /**
     * The settings section: one staged form over the plugin's config namespace.
     * @param props - runtime copy, locale reader, the form snapshot hook, and its actions.
     * @returns the section body.
     */
    function AdaptiveContextSection(props) {
      const { t, edit, resetField, save, discard, useAcwForm } = props
      const state = useAcwForm(snapshot => snapshot)
      const labels = {
        unavailable: t('unavailable'),
        readOnly: t('readOnly'),
        saveFailed: t('saveFailed'),
        save: t('save'),
        saving: t('saving'),
      }
      const children = FIELD_NAMES.map((name) => h(SettingsValueField, {
        key: name,
        id: `plugin-config-acw-${name}`,
        label: t(`${name}Label`),
        hint: t(`${name}Hint`),
        overriddenLabel: t('overridden'),
        resetLabel: t('reset'),
        invalidLabel: NUMERIC_FIELDS.has(name) ? t('invalidNumber') : t('invalidValue'),
        numeric: NUMERIC_FIELDS.has(name),
        disabled: !state.writable,
        ...state.fields[name],
        onEdit: text => edit(name, text),
        onReset: () => resetField(name),
      }))
      return h(SettingsForm, { labels, state, onSave: save, onDiscard: discard }, children)
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'adaptive-context-window: dictionary')
        const t = ctx.locale.bind(NS)
        const form = new SettingsFormModel(ctx.configForms.get(NS), SPECS)
        const store = form.bind(() => {
          const fields = {}
          for (const name of FIELD_NAMES) fields[name] = form.field(name)
          return { ...form.shell(), fields }
        })
        ctx.effect(() => () => { form.dispose() }, 'adaptive-context-window: form subscription')
        // Ordered after Agent presets (20): window policy is a deeper lever.
        ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'adaptive-context-window',
          order: 30,
          label: () => t('nav'),
          locale: NS,
          inject: () => ({ hooks: { acwForm: store }, ...form.actions() }),
        }, AdaptiveContextSection)), 'adaptive-context-window: settings section')
      },
    }
  },
})