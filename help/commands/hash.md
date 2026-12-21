Shows the 5 corpus chunks nearest to the rest of the line, by cosine, with their scores.

Typing `#how does the bundle download retry` embeds that text with the corpus's embedding model, compares it against every live vector for this repo, and prints the top 5 as a card: rank, cosine score, the file and domains the chunk came from, its question and the first line of its answer. No model round is spent, nothing enters the agent's context, and the card is never folded — you asked to read it. Like `!`, it runs at once even while the agent is working; it is never queued as a message.

**It is deliberately raw.** `corpus_search` — what the agent calls — is a pipeline: an exact symbol match can gate the candidate set, domain centroids can gate it again, cosine ranks, a reranker re-ranks, and a score floor can discard the whole shortlist. Every stage earns its place, and every stage can also be the reason a chunk you know is in the corpus never appears. From the outside "the corpus has nothing on this" and "four stages agreed to drop the one chunk that answers it" look identical. `#` skips all of them and reports the single measurement they are arguing about, so you can see which it was.

**Read the numbers, not the ranking.** A top-5 list always has five entries, and cosine's relevant and irrelevant bands sit close together — so the gap between 0.81 and 0.52 is the whole signal, and a list whose best score is 0.41 is telling you the corpus does not cover this. That is why the score is printed.

It says why when it cannot answer: no corpus for this repo, no vectors under the embedding model configured right now (`ayin indulge --embed`), or an embedding endpoint that is slow or down. It never answers those with an empty list.

## Examples

    #how does the bubble tail get positioned
    #retry after a failed download
    #StreakService
