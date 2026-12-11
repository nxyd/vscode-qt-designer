// Encode the actual resolved widget and parent/application palettes. Brush records and whole
// palette tables are shared within a frame; the property editor receives references, not copies.
#ifndef PALETTEEDITOR_H
#define PALETTEEDITOR_H

#include <QByteArray>
#include <QBrush>
#include <QColor>
#include <QGradient>
#include <QHash>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QPalette>
#include <QString>
#include <QWidget>

namespace paletteeditor {

/** QBrush::BrushStyle as the key QFormBuilder writes into the brushstyle attribute. */
inline QString brushStyleName(Qt::BrushStyle style)
{
    switch (style) {
    case Qt::NoBrush: return QStringLiteral("NoBrush");
    case Qt::SolidPattern: return QStringLiteral("SolidPattern");
    case Qt::Dense1Pattern: return QStringLiteral("Dense1Pattern");
    case Qt::Dense2Pattern: return QStringLiteral("Dense2Pattern");
    case Qt::Dense3Pattern: return QStringLiteral("Dense3Pattern");
    case Qt::Dense4Pattern: return QStringLiteral("Dense4Pattern");
    case Qt::Dense5Pattern: return QStringLiteral("Dense5Pattern");
    case Qt::Dense6Pattern: return QStringLiteral("Dense6Pattern");
    case Qt::Dense7Pattern: return QStringLiteral("Dense7Pattern");
    case Qt::HorPattern: return QStringLiteral("HorPattern");
    case Qt::VerPattern: return QStringLiteral("VerPattern");
    case Qt::CrossPattern: return QStringLiteral("CrossPattern");
    case Qt::BDiagPattern: return QStringLiteral("BDiagPattern");
    case Qt::FDiagPattern: return QStringLiteral("FDiagPattern");
    case Qt::DiagCrossPattern: return QStringLiteral("DiagCrossPattern");
    case Qt::LinearGradientPattern: return QStringLiteral("LinearGradientPattern");
    case Qt::RadialGradientPattern: return QStringLiteral("RadialGradientPattern");
    case Qt::ConicalGradientPattern: return QStringLiteral("ConicalGradientPattern");
    case Qt::TexturePattern: return QStringLiteral("TexturePattern");
    }
    return QStringLiteral("SolidPattern");
}

/** Qt::ColorRole key, or nullptr for NoRole / unknown roles. */
inline const char *roleKey(int role)
{
    switch (role) {
    case QPalette::WindowText: return "WindowText";
    case QPalette::Button: return "Button";
    case QPalette::Light: return "Light";
    case QPalette::Midlight: return "Midlight";
    case QPalette::Dark: return "Dark";
    case QPalette::Mid: return "Mid";
    case QPalette::Text: return "Text";
    case QPalette::BrightText: return "BrightText";
    case QPalette::ButtonText: return "ButtonText";
    case QPalette::Base: return "Base";
    case QPalette::Window: return "Window";
    case QPalette::Shadow: return "Shadow";
    case QPalette::Highlight: return "Highlight";
    case QPalette::HighlightedText: return "HighlightedText";
    case QPalette::Link: return "Link";
    case QPalette::LinkVisited: return "LinkVisited";
    case QPalette::AlternateBase: return "AlternateBase";
    case QPalette::ToolTipBase: return "ToolTipBase";
    case QPalette::ToolTipText: return "ToolTipText";
#if QT_VERSION >= QT_VERSION_CHECK(6, 6, 0)
    case QPalette::Accent: return "Accent";
#endif
#if QT_VERSION >= QT_VERSION_CHECK(5, 12, 0)
    case QPalette::PlaceholderText: return "PlaceholderText";
#endif
    default: return nullptr;
    }
}

inline QJsonObject colorRecord(const QColor &color)
{
    return QJsonObject{
        {QStringLiteral("r"), color.red()},
        {QStringLiteral("g"), color.green()},
        {QStringLiteral("b"), color.blue()},
        {QStringLiteral("a"), color.alpha()},
    };
}

inline QJsonObject gradientRecord(const QGradient &gradient)
{
    QJsonObject out;
    switch (gradient.type()) {
    case QGradient::LinearGradient: out[QStringLiteral("type")] = QStringLiteral("LinearGradient"); break;
    case QGradient::RadialGradient: out[QStringLiteral("type")] = QStringLiteral("RadialGradient"); break;
    case QGradient::ConicalGradient: out[QStringLiteral("type")] = QStringLiteral("ConicalGradient"); break;
    default: out[QStringLiteral("type")] = QStringLiteral("NoGradient"); break;
    }
    switch (gradient.spread()) {
    case QGradient::RepeatSpread: out[QStringLiteral("spread")] = QStringLiteral("RepeatSpread"); break;
    case QGradient::ReflectSpread: out[QStringLiteral("spread")] = QStringLiteral("ReflectSpread"); break;
    default: out[QStringLiteral("spread")] = QStringLiteral("PadSpread"); break;
    }
    QJsonArray stops;
    const QGradientStops list = gradient.stops();
    for (const QGradientStop &stop : list) {
        stops.append(QJsonObject{
            {QStringLiteral("position"), stop.first},
            {QStringLiteral("color"), colorRecord(stop.second)},
        });
    }
    out[QStringLiteral("stops")] = stops;
    return out;
}

/** One brush, as QFormBuilder would serialize it into <brush brushstyle="...">. */
inline QJsonObject brushRecord(const QBrush &brush)
{
    QJsonObject out;
    out[QStringLiteral("style")] = brushStyleName(brush.style());
    if (brush.style() == Qt::NoBrush)
        return out;
    if (const QGradient *gradient = brush.gradient())
        out[QStringLiteral("gradient")] = gradientRecord(*gradient);
    else if (brush.style() == Qt::TexturePattern)
        out[QStringLiteral("texture")] = true;
    else
        out[QStringLiteral("color")] = colorRecord(brush.color());
    return out;
}

/**
 * Deduplicated brush records of one render. Widgets inherit the same QBrush instances, so the
 * pool keeps every distinct brush once and the per-widget metadata only carries indices.
 */
class PalettePool
{
public:
    int intern(const QBrush &brush)
    {
        const QJsonObject record = brushRecord(brush);
        const QByteArray key = QJsonDocument(record).toJson(QJsonDocument::Compact);
        const auto known = m_index.constFind(key);
        if (known != m_index.constEnd())
            return known.value();
        const int index = m_records.size();
        m_records.append(record);
        m_index.insert(key, index);
        return index;
    }

    QJsonArray records() const { return m_records; }

private:
    QHash<QByteArray, int> m_index;
    QJsonArray m_records;
};

/** Group -> role -> pool index for one widget; the resolved, inherited palette it is showing. */
inline QJsonObject paletteMap(const QPalette &palette, PalettePool &pool)
{
    const QPalette::ColorGroup groups[] = { QPalette::Active, QPalette::Inactive, QPalette::Disabled };
    const char *const names[] = { "active", "inactive", "disabled" };
    QJsonObject out;
    for (int g = 0; g < 3; ++g) {
        QJsonObject roles;
        for (int r = 0; r < QPalette::NColorRoles; ++r) {
            const char *key = roleKey(r);
            if (!key)
                continue;
            roles[QString::fromLatin1(key)] = pool.intern(palette.brush(groups[g], QPalette::ColorRole(r)));
        }
        out[QString::fromLatin1(names[g])] = roles;
    }
    return out;
}

} // namespace paletteeditor

#endif // PALETTEEDITOR_H
