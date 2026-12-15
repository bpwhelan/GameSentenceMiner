use super::GuideStep;
use std::ops::Range;

fn movement(text: &str) -> bool {
    matches!(text, "移動する" | "移動")
}

// Top-level menu labels in EVE burst error R. Destinations can also be verbs
// (e.g. 外に出る), so Japanese verb endings do not identify command boundaries.
fn command(text: &str) -> bool {
    movement(text)
        || matches!(
            text,
            "話す"
                | "見る・調べる"
                | "聞く"
                | "聴く"
                | "訊く"
                | "考える"
                | "捜す"
                | "待つ"
                | "もちもの"
                | "取る"
                | "使う"
                | "押す"
                | "かえす"
                | "電話をかける"
                | "電話を掛ける"
                | "かける"
                | "入力する"
                | "解除する"
                | "データを調べる"
                | "作成する"
                | "開ける"
                | "読む"
                | "入る"
                | "のぼる"
                | "座る"
                | "寝る"
                | "食べる"
                | "飲む"
                | "注文する"
                | "買う"
                | "支払う"
                | "運ぶ"
                | "助ける"
                | "介抱する"
                | "泳ぐ"
                | "脱ぐ"
                | "着替える"
                | "さわる"
                | "なめる"
                | "抱きしめる"
                | "キスする"
                | "する"
                | "近寄る"
                | "殴る"
                | "たたく"
                | "襲う"
                | "撃つ"
                | "隠れる"
                | "倒れる"
                | "特攻する"
                | "武装解除する"
                | "暴れる"
                | "ガタガタさせる"
                | "引っ張る"
                | "タックル"
        )
}

fn target(step: &GuideStep) -> bool {
    let text = &step.text;
    let label = text
        .rsplit_once('×')
        .filter(|(_, count)| count.trim().parse::<u32>().is_ok())
        .map_or(text.as_str(), |(label, _)| label.trim_end());
    step.kind == "choice" && !command(label) && !label.ends_with("サイトチェンジ")
        && !matches!(label, "検索を終了する" | "買い物" | "他の方法を考える" |
            "さらに後ろを向く" | "この状態を維持" | "ここにいる" | "結婚する" |
            "弥生の部屋に入る" | "犯人入力" | "推理を確定する")
        // Terminal category selections and passcode keys are distinct prompts.
        && !label.split_once('：').is_some_and(|(number, _)| number.parse::<u8>().is_ok())
        && !(label.len() == 1 && label.as_bytes()[0].is_ascii_alphanumeric())
}

pub(super) fn chains(steps: &[GuideStep]) -> Vec<Range<usize>> {
    let mut chains = Vec::new();
    let mut start = 0;
    while start < steps.len() {
        let head = &steps[start];
        let mut end = start + 1;
        if head.kind == "choice" && command(&head.text) && steps.get(end).is_some_and(target) {
            end += 1;
            if movement(&head.text) {
                while steps
                    .get(end)
                    .is_some_and(|s| s.kind == "choice" && movement(&s.text))
                    && steps.get(end + 1).is_some_and(target)
                {
                    end += 2;
                }
            } else {
                // Some routes reopen the same topic/person menu between items.
                // Nested prompts such as 入力する need their own heading each time.
                let repeat_menu = matches!(
                    head.text.as_str(),
                    "話す" | "見る・調べる" | "聞く" | "考える" | "捜す"
                );
                loop {
                    while steps.get(end).is_some_and(target) {
                        end += 1;
                    }
                    if repeat_menu
                        && steps.get(end) == Some(head)
                        && steps.get(end + 1).is_some_and(target)
                    {
                        end += 2;
                    } else {
                        break;
                    }
                }
            }
            chains.push(start..end);
        }
        start = end;
    }
    chains
}

pub(super) fn instruction(steps: &[GuideStep], chain: &Range<usize>, index: usize) -> String {
    let mut text = steps[chain.start].text.clone();
    let travel = movement(&text);
    for step in &steps[index.max(chain.start + 1)..chain.end] {
        if step.text == steps[chain.start].text || (travel && movement(&step.text)) {
            continue;
        }
        text.push_str(if travel { " → " } else { "\n• " });
        text.push_str(&step.text);
    }
    text
}
