import Foundation

extension PageLayout {
    /// The analysis' last step: each line's text from its words.
    mutating func recomputeLineTexts() {
        let children = childLists()
        for i in entities.indices where entities[i].type == .line {
            entities[i].text = nil
            entities[i].text = text(of: i, children)
        }
    }
}
